import http from "node:http";
import https from "node:https";
import { buildError } from "./utils/errors";
import { getMatchingApi, getNowSast, isWithinWindows, ApiDefinition, UserRecord } from "./access";
import { logAccess } from "./logging";
import { config } from "./config";
import { nowUtc } from "./utils/datetime";
import { getSessionUser, isSessionExpired, revokeSession, touchSession } from "./sessions";
import { normalizeRole } from "./middleware/authenticate";
import { db } from "./db/client";
import { sql } from "drizzle-orm";
import { assertSafeTargetUrl } from "./utils/network";

// Headers set on EVERY gateway response (proxied, error or redirect). Upstream
// content is untrusted: a sandboxed CSP gives any HTML an opaque origin with no
// script, no plugins and no framing, nosniff stops type confusion, and CORP keeps
// other sites from embedding the bytes.
export const PROXY_FORCED_RESPONSE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "content-security-policy": "sandbox; default-src 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "cross-origin-resource-policy": "same-origin"
});

const DROPPED_RESPONSE_HEADERS = new Set([
  // State and capabilities an upstream must never grant on the gateway origin.
  "set-cookie",
  "set-cookie2",
  "service-worker-allowed",
  "clear-site-data",
  "refresh",
  "link",
  // Reporting, transport and client-hint policy an upstream must not set for
  // the gateway origin.
  "nel",
  "report-to",
  "reporting-endpoints",
  "alt-svc",
  "accept-ch",
  "critical-ch",
  "strict-transport-security",
  // Hop-by-hop.
  "transfer-encoding",
  "connection",
  "keep-alive",
  "upgrade",
  "te",
  "trailer",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  // Replaced by the forced values above.
  ...Object.keys(PROXY_FORCED_RESPONSE_HEADERS)
]);

// Whole header families dropped by prefix: CSP (incl. -Report-Only), CORS, and
// COOP/COEP/CORP.
const DROPPED_RESPONSE_HEADER_PREFIXES = ["content-security-policy", "access-control-", "cross-origin-"];

function isDroppedResponseHeader(name: string): boolean {
  const key = name.toLowerCase();
  return DROPPED_RESPONSE_HEADERS.has(key) || DROPPED_RESPONSE_HEADER_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/** Apply the forced gateway headers to a response header bag. */
export function applyForcedProxyHeaders(headers: Record<string, string | number>): void {
  for (const key of Object.keys(headers)) {
    if (isDroppedResponseHeader(key)) {
      delete headers[key];
    }
  }
  Object.assign(headers, PROXY_FORCED_RESPONSE_HEADERS);
}

const FORWARDED_REQUEST_HEADERS = new Set([
  "accept",
  "accept-encoding",
  "accept-language",
  "cache-control",
  "content-type",
  "if-match",
  "if-none-match",
  "if-modified-since",
  "pragma",
  "range",
  "user-agent",
  "x-requested-with",
  "x-correlation-id",
  "x-request-id"
]);

function isLoopbackAddress(remoteAddr?: string): boolean {
  if (!remoteAddr) {
    return false;
  }

  const value = remoteAddr.startsWith("::ffff:") ? remoteAddr.slice(7) : remoteAddr;
  return value === "127.0.0.1" || value === "::1";
}

function containsDotSegment(value: string): boolean {
  const candidates = [value.replace(/\\/g, "/")];
  try {
    candidates.push(decodeURIComponent(candidates[0]));
  } catch {
    return true;
  }
  try {
    candidates.push(decodeURIComponent(candidates[1]));
  } catch {
    // A single decode is enough when the second pass is not encoded.
  }

  return candidates.some((candidate) =>
    candidate.split("/").some((segment) => segment === ".." || segment === ".")
  );
}

export function resolveUpstreamUrl(
  targetUrl: string,
  suffix: string
): { ok: true; href: string } | { ok: false; message: string } {
  let target: URL;
  try {
    target = new URL(targetUrl);
  } catch {
    return { ok: false, message: "Target URL is invalid" };
  }

  if (containsDotSegment(suffix) || suffix.includes("\\")) {
    return { ok: false, message: "Upstream path escapes the configured target" };
  }

  const basePath = target.pathname === "/" ? "/" : target.pathname.replace(/\/$/, "");
  const extra = !suffix || suffix === "/" ? "" : suffix.startsWith("/") ? suffix : `/${suffix}`;
  const joined = basePath === "/" ? extra || "/" : `${basePath}${extra}`;

  const resolved = new URL(targetUrl);
  resolved.pathname = joined;
  const resultPath = resolved.pathname;
  const underPrefix = basePath === "/" || resultPath === basePath || resultPath.startsWith(`${basePath}/`);
  if (!underPrefix || resolved.host !== target.host) {
    return { ok: false, message: "Upstream path escapes the configured target" };
  }

  return { ok: true, href: resolved.toString() };
}

/** Upstream response headers minus everything the gateway drops or forces. */
export function filterUpstreamResponseHeaders(headers: Headers): Record<string, string> {
  const upstreamHeaders: Record<string, string> = {};
  headers.forEach((value, key) => {
    if (isDroppedResponseHeader(key)) {
      return;
    }
    upstreamHeaders[key.toLowerCase()] = value;
  });
  return upstreamHeaders;
}

/** The full header set a proxied response is served with: filtered upstream + forced. */
export function buildProxyResponseHeaders(headers: Headers): Record<string, string> {
  return { ...filterUpstreamResponseHeaders(headers), ...PROXY_FORCED_RESPONSE_HEADERS };
}

/** Bearer token from an Authorization header, or undefined. Cookies are never read on the gateway. */
export function gatewayBearerToken(authorization: string | string[] | undefined): string | undefined {
  const value = Array.isArray(authorization) ? authorization[0] : authorization;
  if (!value || !value.startsWith("Bearer ")) {
    return undefined;
  }
  const token = value.slice("Bearer ".length).trim();
  return token || undefined;
}

/** Where an unauthenticated browser on the gateway is sent: the admin host's login page. */
export function gatewayLoginRedirect(adminOrigin: string): string {
  return `${adminOrigin.replace(/\/+$/, "")}/login`;
}

export function isUpstreamRedirect(status: number): boolean {
  return status >= 300 && status < 400;
}

export function isUpstreamTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}

function requestUpstream(
  target: URL,
  address: string,
  family: 4 | 6,
  init: { method: string; headers: Record<string, string>; body?: Buffer; timeoutMs: number; maxBytes: number }
): Promise<Response> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      reject(error);
    };
    const lib = target.protocol === "https:" ? https : http;
    const req = lib.request(
      {
        host: address,
        servername: target.hostname,
        port: target.port || undefined,
        path: `${target.pathname}${target.search}`,
        method: init.method,
        headers: { ...init.headers, host: target.host },
        timeout: init.timeoutMs,
        lookup: (_hostname, _options, callback) => {
          callback(null, address, family);
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk) => {
          const buf = Buffer.from(chunk);
          total += buf.length;
          if (total > init.maxBytes) {
            res.destroy();
            req.destroy();
            fail(new Error("RESPONSE_TOO_LARGE"));
            return;
          }
          chunks.push(buf);
        });
        res.on("end", () => {
          if (settled) {
            return;
          }
          settled = true;
          const headers = new Headers();
          for (const [key, value] of Object.entries(res.headers)) {
            if (value === undefined) {
              continue;
            }
            headers.set(key, Array.isArray(value) ? value.join(", ") : String(value));
          }
          resolve(new Response(Buffer.concat(chunks), { status: res.statusCode ?? 502, headers }));
        });
      }
    );
    req.on("timeout", () => {
      req.destroy();
      const error = new Error("Upstream request timed out");
      error.name = "TimeoutError";
      fail(error);
    });
    req.on("error", (error) => fail(error));
    if (init.body && !["GET", "HEAD"].includes(init.method)) {
      req.write(init.body);
    }
    req.end();
  });
}

function getClientIp(headers: Record<string, string | string[] | undefined>, remoteAddr?: string): string {
  const header = headers["x-forwarded-for"] as string | undefined;
  if (header && isLoopbackAddress(remoteAddr)) {
    return header.split(",")[0].trim();
  }
  return remoteAddr ?? "unknown";
}

export function filterProxyHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string> {
  const proxyHeaders: Record<string, string> = {};

  for (const [key, value] of Object.entries(headers)) {
    const lowerKey = key.toLowerCase();
    if (!value || !FORWARDED_REQUEST_HEADERS.has(lowerKey)) {
      continue;
    }
    proxyHeaders[lowerKey] = Array.isArray(value) ? value.join(",") : String(value);
  }

  return proxyHeaders;
}

async function readBodyWithLimit(request: Request, maxBytes: number): Promise<Buffer | undefined> {
  if (["GET", "HEAD"].includes(request.method) || !request.body) {
    return undefined;
  }

  const reader = request.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }

    const chunk = Buffer.from(value);
    total += chunk.length;
    if (total > maxBytes) {
      throw new Error("REQUEST_TOO_LARGE");
    }

    chunks.push(chunk);
  }

  return chunks.length > 0 ? Buffer.concat(chunks) : undefined;
}

async function readResponseWithLimit(response: Response, maxBytes: number): Promise<{ body: Buffer; responseBytes: number }> {
  if (!response.body) {
    return { body: Buffer.alloc(0), responseBytes: 0 };
  }

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }

    const chunk = Buffer.from(value);
    total += chunk.length;
    if (total > maxBytes) {
      throw new Error("RESPONSE_TOO_LARGE");
    }

    chunks.push(chunk);
  }

  return { body: Buffer.concat(chunks), responseBytes: total };
}

function computeHeaderBytes(headers: Record<string, string>): number {
  let total = 0;
  for (const [key, value] of Object.entries(headers)) {
    total += Buffer.byteLength(`${key}: ${value}\r\n`);
  }
  total += 2;
  return total;
}

async function organizationIsActive(organizationId: number): Promise<boolean> {
  const rows = await db.execute(
    sql`SELECT s.name AS status_name FROM organizations o JOIN organization_statuses s ON o.status_id = s.id WHERE o.id = ${organizationId}`
  );
  const data = rows[0] as unknown as { status_name: string }[];
  return data[0]?.status_name === "active";
}

async function isAssigned(userId: number, apiId: number): Promise<boolean> {
  const rows = await db.execute(
    sql`SELECT id FROM user_api_permissions WHERE user_id = ${userId} AND api_id = ${apiId}`
  );
  const data = rows[0] as unknown as { id: number }[];
  return data && data.length > 0;
}

async function authorize(
  deps: ProxyDeps,
  api: ApiDefinition,
  headers: Record<string, string | string[] | undefined>
): Promise<{
  allowed: boolean;
  reason?: { code: string; status: number; message: string; details?: Record<string, unknown> };
  user: UserRecord | null;
}> {
  if (api.ownership_conflict) {
    return { allowed: false, reason: { code: "BASE_PATH_OWNERSHIP_CONFLICT", status: 403, message: "API path ownership conflict" }, user: null };
  }
  let user: UserRecord | null = null;
  // Gateway auth is bearer-only. The admin session cookie is host-only to the
  // admin origin and is deliberately never accepted here, so a browser visiting
  // gateway content carries no ambient admin credential.
  const token = gatewayBearerToken(headers.authorization);
  let sessionId: number | null = null;

  if (token) {
    const session = await getSessionUser(token);
    if (!session) {
      return { allowed: false, reason: { code: "INVALID_TOKEN", status: 401, message: "Invalid token" }, user: null };
    }
    if (session.status !== "active") {
      return { allowed: false, reason: { code: "USER_ARCHIVED", status: 403, message: "User archived" }, user: null };
    }
    if (isSessionExpired(session, config.sessionIdleSeconds, config.sessionHardMaxSeconds)) {
      await revokeSession(session.session_id);
      return { allowed: false, reason: { code: "SESSION_EXPIRED", status: 401, message: "Session expired" }, user: null };
    }
    user = {
      id: session.user_id,
      organization_id: session.organization_id,
      role: normalizeRole(session.role),
      status: session.status
    };
    sessionId = session.session_id;
    await touchSession(sessionId);
  }

  if (!(await deps.organizationIsActive(api.organization_id))) {
    return { allowed: false, reason: { code: "ORG_ARCHIVED", status: 403, message: "Organization archived" }, user };
  }

  if (api.is_enabled === 0) {
    return { allowed: false, reason: { code: "API_DISABLED", status: 403, message: "API disabled" }, user };
  }

  if (user && user.role === "global_admin") {
    return { allowed: true, user };
  }

  const now = getNowSast();
  if (api.always_on === 0) {
    const inApiWindow = await isWithinWindows("api", api.id, now);
    if (!inApiWindow) {
      return {
        allowed: false,
        reason: { code: "API_OUTSIDE_ALLOWED_HOURS", status: 403, message: "API outside allowed hours" },
        user
      };
    }
  }

  if (api.is_public === 1) {
    return { allowed: true, user };
  }

  if (!user) {
    return { allowed: false, reason: { code: "AUTH_REQUIRED", status: 401, message: "Authorization required" }, user: null };
  }

  if (user.status !== "active") {
    return { allowed: false, reason: { code: "USER_ARCHIVED", status: 403, message: "User archived" }, user };
  }

  if (user.role !== "global_admin" && user.organization_id !== api.organization_id) {
    return { allowed: false, reason: { code: "USER_ORG_MISMATCH", status: 403, message: "Organization mismatch" }, user };
  }

  const inUserWindow = await isWithinWindows("user", user.id, now);
  if (!inUserWindow) {
    return {
      allowed: false,
      reason: { code: "USER_OUTSIDE_ALLOWED_HOURS", status: 403, message: "User outside allowed hours" },
      user
    };
  }

  const assigned = await isAssigned(user.id, api.id);
  if (!assigned) {
    return {
      allowed: false,
      reason: { code: "USER_NOT_ASSIGNED_TO_API", status: 403, message: "User not assigned" },
      user
    };
  }

  return { allowed: true, user };
}

export type ProxyContext = {
  request: Request;
  set: { status?: number | string; headers: Record<string, string | number> };
  headers: Record<string, string | undefined>;
  server?: { requestIP?: (request: Request) => { address?: string } | null | undefined } | null;
};

/** What the proxy reaches outside itself. Injectable so tests can run the real
 * handler against a local upstream without a database. */
export type ProxyDeps = {
  getMatchingApi: (path: string) => Promise<ApiDefinition | null | undefined>;
  organizationIsActive: (organizationId: number) => Promise<boolean>;
  logAccess: typeof logAccess;
  assertSafeTargetUrl: typeof assertSafeTargetUrl;
  maxRequestBytes: () => number;
};

const defaultProxyDeps: ProxyDeps = {
  getMatchingApi,
  organizationIsActive,
  logAccess,
  assertSafeTargetUrl,
  maxRequestBytes: () => config.proxyMaxRequestBytes
};

export function createProxyHandler(overrides: Partial<ProxyDeps> = {}) {
  const deps: ProxyDeps = { ...defaultProxyDeps, ...overrides };
  return (context: ProxyContext) => proxyRequest(context, deps);
}

export const handleProxy = createProxyHandler();

async function proxyRequest(context: ProxyContext, deps: ProxyDeps) {
  const { request, set, headers, server } = context;
  // Forced first, so every exit path (404, deny, redirect, 5xx) carries them.
  applyForcedProxyHeaders(set.headers);
  const start = Date.now();
  const url = new URL(request.url);
  const remoteAddress = server?.requestIP?.(request)?.address;
  const api = await deps.getMatchingApi(url.pathname);

  if (!api) {
    set.status = 404;
    return buildError("API_NOT_FOUND", "API not found", { path: url.pathname });
  }

  const decision = await authorize(deps, api, headers);
  if (!decision.allowed) {
    const status = decision.reason!.status;
    if (
      decision.reason!.code === "AUTH_REQUIRED" ||
      decision.reason!.code === "SESSION_EXPIRED" ||
      decision.reason!.code === "INVALID_TOKEN"
    ) {
      const accept = (headers.accept as string) || "";
      if (accept.includes("text/html")) {
        // Login lives on the admin host. No returnTo: the requested path belongs
        // to the gateway host, not to the admin UI.
        set.status = 302;
        set.headers["Location"] = gatewayLoginRedirect(config.adminOrigin);
        return;
      }
    }

    const errorPayload = buildError(decision.reason!.code, decision.reason!.message, decision.reason!.details ?? {});
    const responseBody = JSON.stringify(errorPayload);
    await deps.logAccess({
      organizationId: api.organization_id,
      userId: decision.user?.id ?? null,
      apiId: api.id,
      method: request.method,
      path: url.pathname,
      status,
      requestBytes: Number.parseInt(String(headers["content-length"] ?? 0), 10) || 0,
      responseBytes: Buffer.byteLength(responseBody),
      responseHeaderBytes: 0,
      durationMs: Date.now() - start,
      clientIp: getClientIp(headers, remoteAddress),
      denyReasonCode: decision.reason!.code,
      createdAtUtc: nowUtc()
    });
    set.status = status;
    return errorPayload;
  }

  const basePath = api.base_path;
  const suffix = url.pathname.startsWith(basePath) ? url.pathname.slice(basePath.length) : url.pathname;
  const resolvedTarget = resolveUpstreamUrl(api.target_url, suffix || "/");
  if (!resolvedTarget.ok) {
    const errorPayload = buildError("UPSTREAM_FORBIDDEN", resolvedTarget.message);
    await deps.logAccess({
      organizationId: api.organization_id,
      userId: decision.user?.id ?? null,
      apiId: api.id,
      method: request.method,
      path: url.pathname,
      status: 502,
      requestBytes: 0,
      responseBytes: Buffer.byteLength(JSON.stringify(errorPayload)),
      responseHeaderBytes: 0,
      durationMs: Date.now() - start,
      clientIp: getClientIp(headers, remoteAddress),
      denyReasonCode: null,
      createdAtUtc: nowUtc()
    });
    set.status = 502;
    return errorPayload;
  }

  const upstreamUrl = new URL(resolvedTarget.href);
  upstreamUrl.search = url.search;

  const proxyHeaders = filterProxyHeaders(headers);
  proxyHeaders["x-forwarded-for"] = getClientIp(headers, remoteAddress);
  proxyHeaders["x-forwarded-proto"] = "https";

  let requestBytes = 0;
  let body: Buffer | undefined;

  try {
    body = await readBodyWithLimit(request, deps.maxRequestBytes());
    requestBytes = body?.length ?? 0;
  } catch (error) {
    if (error instanceof Error && error.message === "REQUEST_TOO_LARGE") {
      const errorPayload = buildError("REQUEST_TOO_LARGE", "Proxy request body exceeds the configured limit");
      await deps.logAccess({
        organizationId: api.organization_id,
        userId: decision.user?.id ?? null,
        apiId: api.id,
        method: request.method,
        path: url.pathname,
        status: 413,
        requestBytes: deps.maxRequestBytes(),
        responseBytes: Buffer.byteLength(JSON.stringify(errorPayload)),
        responseHeaderBytes: 0,
        durationMs: Date.now() - start,
        clientIp: getClientIp(headers, remoteAddress),
        denyReasonCode: null,
        createdAtUtc: nowUtc()
      });
      set.status = 413;
      return errorPayload;
    }
    throw error;
  }

  try {
    const targetSafety = await deps.assertSafeTargetUrl(api.target_url);
    if (!targetSafety.ok) {
      throw new Error("UPSTREAM_FORBIDDEN");
    }

    const upstreamResponse = await requestUpstream(upstreamUrl, targetSafety.address, targetSafety.family, {
      method: request.method,
      headers: proxyHeaders,
      body,
      timeoutMs: config.proxyTimeoutMs,
      maxBytes: config.proxyMaxResponseBytes
    });

    if (isUpstreamRedirect(upstreamResponse.status)) {
      throw new Error("UPSTREAM_REDIRECT");
    }

    const upstreamHeaders = buildProxyResponseHeaders(upstreamResponse.headers);

    const responseHeaderBytes = computeHeaderBytes(upstreamHeaders);
    const { body: upstreamBody, responseBytes } = await readResponseWithLimit(
      upstreamResponse,
      config.proxyMaxResponseBytes
    );

    await deps.logAccess({
      organizationId: api.organization_id,
      userId: decision.user?.id ?? null,
      apiId: api.id,
      method: request.method,
      path: url.pathname,
      status: upstreamResponse.status,
      requestBytes,
      responseBytes,
      responseHeaderBytes,
      durationMs: Date.now() - start,
      clientIp: getClientIp(headers, remoteAddress),
      denyReasonCode: null,
      createdAtUtc: nowUtc()
    });

    set.status = upstreamResponse.status;
    for (const [key, value] of Object.entries(upstreamHeaders)) {
      set.headers[key] = value;
    }
    return upstreamBody;
  } catch (error) {
    const tooLarge = error instanceof Error && error.message === "RESPONSE_TOO_LARGE";
    const forbidden = error instanceof Error && error.message === "UPSTREAM_FORBIDDEN";
    const timedOut = isUpstreamTimeout(error);
    const errorPayload = buildError(
      tooLarge ? "RESPONSE_TOO_LARGE" : forbidden ? "UPSTREAM_FORBIDDEN" : "UPSTREAM_ERROR",
      tooLarge
        ? "Upstream response body exceeds the configured limit"
        : forbidden
          ? "Target URL points to a forbidden private or local address"
          : timedOut
            ? "Upstream request timed out"
            : error instanceof Error && error.message === "UPSTREAM_REDIRECT"
              ? "Upstream redirect was not followed"
              : "Upstream request failed"
    );
    const status = 502;
    await deps.logAccess({
      organizationId: api.organization_id,
      userId: decision.user?.id ?? null,
      apiId: api.id,
      method: request.method,
      path: url.pathname,
      status,
      requestBytes,
      responseBytes: Buffer.byteLength(JSON.stringify(errorPayload)),
      responseHeaderBytes: 0,
      durationMs: Date.now() - start,
      clientIp: getClientIp(headers, remoteAddress),
      denyReasonCode: null,
      createdAtUtc: nowUtc()
    });
    set.status = status;
    return errorPayload;
  }
}
