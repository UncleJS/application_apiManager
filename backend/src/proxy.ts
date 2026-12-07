// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { buildError } from "./utils/errors";
import { getMatchingApi, windowClock, isWithinWindows, ApiDefinition, UserRecord } from "./access";
import { logAccess, type AccessLogEntry } from "./logging";
import { config } from "./config";
import { nowUtc } from "./utils/datetime";
import { getSessionUser, isSessionExpired, revokeSession, sessionAccountBlock, touchSessionThrottled } from "./sessions";
import {
  checkGatewayToken,
  gatewayTokenHashMatches,
  gatewayTokenPrefix,
  isGatewayTokenFormat,
  loadGatewayToken,
  shouldTouchToken,
  tokenScopeIncludes,
  touchGatewayToken
} from "./gatewayTokens";
import { normalizeRole } from "./middleware/authenticate";
import { db } from "./db/client";
import { dbErrorMessage } from "./db/errors";
import { sql } from "drizzle-orm";
import { assertSafeTargetUrl } from "./utils/network";
import { clientIpFrom, ipLimitKey } from "./utils/clientIp";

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

/**
 * Every code the gateway records in access_logs.deny_reason_id. Each one must be
 * seeded in `deny_reasons` by a migration (checked by proxy.denyReasons.test.ts).
 */
export const DENY_REASON_CODES = [
  "API_DISABLED",
  "API_OUTSIDE_ALLOWED_HOURS",
  "AUTH_REQUIRED",
  "BASE_PATH_OWNERSHIP_CONFLICT",
  "INVALID_TOKEN",
  "ORG_ARCHIVED",
  "PASSWORD_CHANGE_REQUIRED",
  "SESSION_EXPIRED",
  "SESSION_TOKEN_NOT_ACCEPTED",
  "TOKEN_EXPIRED",
  "TOKEN_REVOKED",
  "TOKEN_SCOPE_DENIED",
  "USER_ARCHIVED",
  "USER_NOT_ASSIGNED_TO_API",
  "USER_ORG_MISMATCH",
  "USER_OUTSIDE_ALLOWED_HOURS"
] as const;

export type DenyReasonCode = (typeof DENY_REASON_CODES)[number];

/**
 * Set on every request the gateway sends upstream. A request that arrives
 * carrying it has come back through the gateway (a target pointing at itself,
 * directly or through another proxy) and is refused before any lookup.
 */
export const LOOP_GUARD_HEADER = "x-api-manager-gateway";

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

/**
 * The bare hostname of an upstream URL (URL keeps IPv6 literals bracketed) and
 * the TLS SNI name to send: a DNS name only, never an IP literal.
 */
export function upstreamHostParts(target: URL): { hostname: string; servername: string | undefined } {
  const hostname = target.hostname.replace(/^\[|\]$/g, "");
  return { hostname, servername: isIP(hostname) ? undefined : hostname };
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
    const { servername } = upstreamHostParts(target);
    const req = lib.request(
      {
        host: address.replace(/^\[|\]$/g, ""),
        ...(servername ? { servername } : {}),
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

// Only the last X-Forwarded-For hop (the one the in-pod Caddy appended) is
// trusted; earlier hops are client-supplied.
function getClientIp(headers: Record<string, string | string[] | undefined>, remoteAddr?: string): string {
  return clientIpFrom(remoteAddr, headers["x-forwarded-for"]);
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

/**
 * Reads the whole request body, up to `maxBytes`, within `timeoutMs` in total.
 * The deadline covers the whole body, so a client trickling one byte at a time
 * cannot hold the request open. On expiry the reader is cancelled and
 * REQUEST_TIMEOUT is thrown.
 */
export async function readBodyWithLimit(
  request: Request,
  maxBytes: number,
  timeoutMs: number
): Promise<Buffer | undefined> {
  if (["GET", "HEAD"].includes(request.method) || !request.body) {
    return undefined;
  }

  const reader = request.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("REQUEST_TIMEOUT")), timeoutMs);
  });

  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), deadline]);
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
  } catch (error) {
    reader.cancel().catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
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

type DenyReason = { code: DenyReasonCode; status: number; message: string; details?: Record<string, unknown> };

export type AuthorizeDecision = {
  allowed: boolean;
  reason?: DenyReason;
  user: UserRecord | null;
  /** The gateway API token the request was made with, if any (for logging and limits). */
  tokenId: number | null;
};

type Credential =
  | { ok: true; user: UserRecord | null; tokenId: number | null; tokenLastUsedUtc?: string | Date | null }
  | { ok: false; reason: DenyReason; user: UserRecord | null; tokenId: number | null };

/**
 * Resolves the bearer credential, if any. A value in the gateway token format
 * is only ever checked as a gateway token; anything else is only ever checked
 * as a session token, and only while GATEWAY_ACCEPT_SESSION_TOKENS is on.
 */
async function resolveCredential(deps: ProxyDeps, api: ApiDefinition, token: string | undefined): Promise<Credential> {
  if (!token) {
    return { ok: true, user: null, tokenId: null };
  }
  if (isGatewayTokenFormat(token)) {
    const prefix = gatewayTokenPrefix(token);
    const record = prefix ? await deps.loadGatewayToken(prefix) : null;
    if (!record || !gatewayTokenHashMatches(token, record.token_hash)) {
      return { ok: false, reason: { code: "INVALID_TOKEN", status: 401, message: "Invalid token" }, user: null, tokenId: null };
    }
    const check = checkGatewayToken(record);
    if (!check.ok) {
      return { ok: false, reason: { code: check.code, status: check.status, message: check.message }, user: null, tokenId: record.id };
    }
    const user: UserRecord = {
      id: Number(record.user_id),
      organization_id: Number(record.organization_id),
      role: normalizeRole(record.role),
      status: record.status
    };
    // Scope first: a token never reaches an API outside its scope, even a
    // public one or (for a global admin's token) any other.
    if (!(await deps.tokenScopeIncludes(record.id, api.id))) {
      return {
        ok: false,
        reason: { code: "TOKEN_SCOPE_DENIED", status: 403, message: "API not in token scope" },
        user,
        tokenId: record.id
      };
    }
    // last_used_UTC is written by authorize(), and only once the request is allowed.
    return { ok: true, user, tokenId: record.id, tokenLastUsedUtc: record.last_used_utc };
  }

  if (!deps.acceptSessionTokens()) {
    return {
      ok: false,
      reason: {
        code: "SESSION_TOKEN_NOT_ACCEPTED",
        status: 401,
        message: "Session tokens are not accepted on the gateway. Use a gateway API token."
      },
      user: null,
      tokenId: null
    };
  }
  const session = await deps.loadSession(token);
  if (!session) {
    return { ok: false, reason: { code: "INVALID_TOKEN", status: 401, message: "Invalid token" }, user: null, tokenId: null };
  }
  if (isSessionExpired(session, config.sessionIdleSeconds, config.sessionHardMaxSeconds)) {
    if (!session.revoked_at_utc) {
      await deps.revokeSession(session.session_id);
    }
    return { ok: false, reason: { code: "SESSION_EXPIRED", status: 401, message: "Session expired" }, user: null, tokenId: null };
  }
  // The user, or the user's own organization, has been archived.
  const block = sessionAccountBlock(session);
  if (block) {
    return { ok: false, reason: { code: block.code, status: 403, message: block.message }, user: null, tokenId: null };
  }
  if (Number(session.must_change_password ?? 0)) {
    return {
      ok: false,
      reason: { code: "PASSWORD_CHANGE_REQUIRED", status: 403, message: "Password change required" },
      user: null,
      tokenId: null
    };
  }
  await deps.touchSession(session, config.sessionTouchIntervalSeconds);
  return {
    ok: true,
    user: {
      id: session.user_id,
      organization_id: session.organization_id,
      role: normalizeRole(session.role),
      status: session.status
    },
    tokenId: null
  };
}

async function authorize(
  deps: ProxyDeps,
  api: ApiDefinition,
  headers: Record<string, string | string[] | undefined>
): Promise<AuthorizeDecision> {
  if (api.ownership_conflict) {
    return {
      allowed: false,
      reason: { code: "BASE_PATH_OWNERSHIP_CONFLICT", status: 403, message: "API path ownership conflict" },
      user: null,
      tokenId: null
    };
  }
  // Gateway auth is bearer-only. The admin session cookie is host-only to the
  // admin origin and is deliberately never accepted here, so a browser visiting
  // gateway content carries no ambient admin credential.
  const credential = await resolveCredential(deps, api, gatewayBearerToken(headers.authorization));
  const { user, tokenId } = credential;
  if (!credential.ok) {
    return { allowed: false, reason: credential.reason, user, tokenId };
  }
  const deny = (reason: DenyReason): AuthorizeDecision => ({ allowed: false, reason, user, tokenId });
  // A gateway token counts as used only when it got a request through: denied
  // attempts (scope, windows, assignment) leave last_used_UTC alone.
  const tokenLastUsedUtc = credential.tokenLastUsedUtc ?? null;
  const allow = async (): Promise<AuthorizeDecision> => {
    if (tokenId !== null && shouldTouchToken(tokenLastUsedUtc)) {
      try {
        await deps.touchGatewayToken(tokenId);
      } catch (error) {
        console.error("gateway token touch failed:", dbErrorMessage(error));
      }
    }
    return { allowed: true, user, tokenId };
  };

  if (!(await deps.organizationIsActive(api.organization_id))) {
    return deny({ code: "ORG_ARCHIVED", status: 403, message: "Organization archived" });
  }

  if (api.is_enabled === 0) {
    return deny({ code: "API_DISABLED", status: 403, message: "API disabled" });
  }

  if (user && user.role === "global_admin") {
    return allow();
  }

  const now = windowClock();
  if (api.always_on === 0) {
    const inApiWindow = await deps.isWithinWindows("api", api.id, now);
    if (!inApiWindow) {
      return deny({ code: "API_OUTSIDE_ALLOWED_HOURS", status: 403, message: "API outside allowed hours" });
    }
  }

  if (api.is_public === 1) {
    return allow();
  }

  if (!user) {
    return { allowed: false, reason: { code: "AUTH_REQUIRED", status: 401, message: "Authorization required" }, user: null, tokenId };
  }

  if (user.status !== "active") {
    return deny({ code: "USER_ARCHIVED", status: 403, message: "User archived" });
  }

  if (user.organization_id !== api.organization_id) {
    return deny({ code: "USER_ORG_MISMATCH", status: 403, message: "Organization mismatch" });
  }

  const inUserWindow = await deps.isWithinWindows("user", user.id, now);
  if (!inUserWindow) {
    return deny({ code: "USER_OUTSIDE_ALLOWED_HOURS", status: 403, message: "User outside allowed hours" });
  }

  const assigned = await deps.isAssigned(user.id, api.id);
  if (!assigned) {
    return deny({ code: "USER_NOT_ASSIGNED_TO_API", status: 403, message: "User not assigned" });
  }

  return allow();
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
  /** Most requests at the upstream at once; more are refused with 503 PROXY_BUSY. */
  maxConcurrency: () => number;
  /** Whole-body deadline for the request body; slower uploads get 408. */
  bodyTimeoutMs: () => number;
  /** The client address a request is counted under for the per-client cap. */
  clientIp: (context: ProxyContext) => string;
  /** Session-token lookup and upkeep (deprecated gateway credential). */
  loadSession: typeof getSessionUser;
  revokeSession: typeof revokeSession;
  touchSession: typeof touchSessionThrottled;
  /** GATEWAY_ACCEPT_SESSION_TOKENS. */
  acceptSessionTokens: () => boolean;
  /** Gateway API token lookup, scope and last-used upkeep. */
  loadGatewayToken: typeof loadGatewayToken;
  tokenScopeIncludes: typeof tokenScopeIncludes;
  touchGatewayToken: typeof touchGatewayToken;
  isWithinWindows: typeof isWithinWindows;
  isAssigned: (userId: number, apiId: number) => Promise<boolean>;
};

const defaultProxyDeps: ProxyDeps = {
  getMatchingApi,
  organizationIsActive,
  logAccess,
  assertSafeTargetUrl,
  maxRequestBytes: () => config.proxyMaxRequestBytes,
  maxConcurrency: () => config.proxyMaxConcurrency,
  bodyTimeoutMs: () => config.proxyBodyTimeoutMs,
  clientIp: ({ headers, server, request }) => getClientIp(headers, server?.requestIP?.(request)?.address),
  loadSession: getSessionUser,
  revokeSession,
  touchSession: touchSessionThrottled,
  acceptSessionTokens: () => config.gatewayAcceptSessionTokens !== false,
  loadGatewayToken,
  tokenScopeIncludes,
  touchGatewayToken,
  isWithinWindows,
  isAssigned
};

/** One client (IPv6 grouped by /64) may hold at most a quarter of the slots. */
export function perClientLimit(maxConcurrency: number): number {
  return Math.max(1, Math.ceil(maxConcurrency / 4));
}

/**
 * Requests admitted at once, counting those still reading their body. Bounds
 * the memory held by buffered bodies across all clients.
 */
export function admissionLimit(maxConcurrency: number): number {
  return maxConcurrency * 4;
}

function proxyBusy(context: ProxyContext, message: string) {
  applyForcedProxyHeaders(context.set.headers);
  context.set.status = 503;
  context.set.headers["retry-after"] = "1";
  return buildError("PROXY_BUSY", message);
}

/** Takes a global slot, or returns false when all are in use. */
type AcquireSlot = () => boolean;
/** Counts a request against its gateway API token, or returns false when the token is at its cap. */
type HoldToken = (tokenId: number) => boolean;

export function createProxyHandler(overrides: Partial<ProxyDeps> = {}) {
  const deps: ProxyDeps = { ...defaultProxyDeps, ...overrides };
  // Each proxied request buffers up to the request and response limits in
  // memory. A global slot (bounding upstream sockets and response buffers) is
  // taken only once the body has been read under its own deadline, so slow
  // uploads cannot hold slots. Admission (reading or in flight) is capped at
  // admissionLimit(max) overall, which bounds buffered request bodies, and at
  // perClientLimit(max) per client, so one source cannot fill either.
  let inFlight = 0;
  let admitted = 0;
  const perClient = new Map<string, number>();
  // The per-client cap applies per gateway API token as well, so one token used
  // from many addresses cannot take more than its share either.
  const perToken = new Map<number, number>();
  return async (context: ProxyContext) => {
    const max = deps.maxConcurrency();
    const clientKey = ipLimitKey(deps.clientIp(context));
    const held = perClient.get(clientKey) ?? 0;
    if (held >= perClientLimit(max)) {
      return proxyBusy(context, "Too many requests from this client in flight. Try again shortly.");
    }
    if (admitted >= admissionLimit(max)) {
      return proxyBusy(context, "Too many requests in flight. Try again shortly.");
    }
    admitted += 1;
    perClient.set(clientKey, held + 1);
    let holdsSlot = false;
    const acquire: AcquireSlot = () => {
      if (inFlight >= max) {
        return false;
      }
      inFlight += 1;
      holdsSlot = true;
      return true;
    };
    let heldToken: number | null = null;
    const holdToken: HoldToken = (tokenId) => {
      const count = perToken.get(tokenId) ?? 0;
      if (count >= perClientLimit(max)) {
        return false;
      }
      perToken.set(tokenId, count + 1);
      heldToken = tokenId;
      return true;
    };
    try {
      return await proxyRequest(context, deps, acquire, holdToken);
    } finally {
      if (heldToken !== null) {
        const tokenLeft = (perToken.get(heldToken) ?? 1) - 1;
        if (tokenLeft <= 0) {
          perToken.delete(heldToken);
        } else {
          perToken.set(heldToken, tokenLeft);
        }
      }
      if (holdsSlot) {
        inFlight -= 1;
      }
      admitted -= 1;
      const left = (perClient.get(clientKey) ?? 1) - 1;
      if (left <= 0) {
        perClient.delete(clientKey);
      } else {
        perClient.set(clientKey, left);
      }
    }
  };
}

/** Access-log write that can never change the proxy's response. */
async function recordAccess(deps: ProxyDeps, entry: AccessLogEntry): Promise<void> {
  try {
    await deps.logAccess(entry);
  } catch (error) {
    console.error("access log write failed:", dbErrorMessage(error));
  }
}

export const handleProxy = createProxyHandler();

async function proxyRequest(context: ProxyContext, deps: ProxyDeps, acquireSlot: AcquireSlot, holdToken: HoldToken) {
  const { request, set, headers, server } = context;
  // Forced first, so every exit path (404, deny, redirect, 5xx) carries them.
  applyForcedProxyHeaders(set.headers);
  const start = Date.now();
  const url = new URL(request.url);
  const remoteAddress = server?.requestIP?.(request)?.address;

  if (request.headers.has(LOOP_GUARD_HEADER)) {
    set.status = 508;
    return buildError("LOOP_DETECTED", "Request already passed through this gateway");
  }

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
    await recordAccess(deps, {
      organizationId: api.organization_id,
      userId: decision.user?.id ?? null,
      gatewayTokenId: decision.tokenId,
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

  if (decision.tokenId !== null && !holdToken(decision.tokenId)) {
    return proxyBusy(context, "Too many requests with this token in flight. Try again shortly.");
  }

  const basePath = api.base_path;
  const suffix = url.pathname.startsWith(basePath) ? url.pathname.slice(basePath.length) : url.pathname;
  const resolvedTarget = resolveUpstreamUrl(api.target_url, suffix || "/");
  if (!resolvedTarget.ok) {
    const errorPayload = buildError("UPSTREAM_FORBIDDEN", resolvedTarget.message);
    await recordAccess(deps, {
      organizationId: api.organization_id,
      userId: decision.user?.id ?? null,
      gatewayTokenId: decision.tokenId,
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
  proxyHeaders[LOOP_GUARD_HEADER] = "1";

  let requestBytes = 0;
  let body: Buffer | undefined;

  try {
    body = await readBodyWithLimit(request, deps.maxRequestBytes(), deps.bodyTimeoutMs());
    requestBytes = body?.length ?? 0;
  } catch (error) {
    if (error instanceof Error && error.message === "REQUEST_TOO_LARGE") {
      const errorPayload = buildError("REQUEST_TOO_LARGE", "Proxy request body exceeds the configured limit");
      await recordAccess(deps, {
        organizationId: api.organization_id,
        userId: decision.user?.id ?? null,
      gatewayTokenId: decision.tokenId,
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
    if (error instanceof Error && error.message === "REQUEST_TIMEOUT") {
      const errorPayload = buildError("REQUEST_TIMEOUT", "The request body was not received in time");
      await recordAccess(deps, {
        organizationId: api.organization_id,
        userId: decision.user?.id ?? null,
      gatewayTokenId: decision.tokenId,
        apiId: api.id,
        method: request.method,
        path: url.pathname,
        status: 408,
        requestBytes: 0,
        responseBytes: Buffer.byteLength(JSON.stringify(errorPayload)),
        responseHeaderBytes: 0,
        durationMs: Date.now() - start,
        clientIp: getClientIp(headers, remoteAddress),
        denyReasonCode: null,
        createdAtUtc: nowUtc()
      });
      set.status = 408;
      set.headers["connection"] = "close";
      return errorPayload;
    }
    throw error;
  }

  // Only now, with the body in hand, is a global slot taken.
  if (!acquireSlot()) {
    return proxyBusy(context, "The gateway is busy. Try again shortly.");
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

    await recordAccess(deps, {
      organizationId: api.organization_id,
      userId: decision.user?.id ?? null,
      gatewayTokenId: decision.tokenId,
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
    await recordAccess(deps, {
      organizationId: api.organization_id,
      userId: decision.user?.id ?? null,
      gatewayTokenId: decision.tokenId,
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
