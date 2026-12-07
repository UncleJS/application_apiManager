// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import crypto from "node:crypto";
import { Elysia } from "elysia";
import { swagger } from "@elysiajs/swagger";
import { cors } from "@elysiajs/cors";
import { config } from "./config";
import { authPlugin } from "./routes/auth";
import { orgsPlugin } from "./routes/orgs";
import { usersPlugin } from "./routes/users";
import { apisPlugin } from "./routes/apis";
import { permissionsPlugin } from "./routes/permissions";
import { windowsPlugin } from "./routes/windows";
import { reportsPlugin } from "./routes/reports";
import { sessionsPlugin } from "./routes/sessions";
import { tokensPlugin } from "./routes/tokens";
import { lookupsPlugin } from "./routes/lookups";
import { auditPlugin } from "./routes/audit";
import { authenticatePlugin } from "./middleware/authenticate";
import { csrfGuard } from "./middleware/csrf";
import { applyForcedProxyHeaders, handleProxy, type ProxyContext } from "./proxy";
import { buildError } from "./utils/errors";
import type { ProtectedContext } from "./types/http";
import { pool } from "./db/client";
import { loggableError } from "./db/errors";
import { RootResponse, StatusResponse } from "./schemas/responses";

// Two listeners, two apps:
// - admin (PORT, 3001): the management API only, reached through the admin
//   host's /api. It has NO catch-all, so nothing here can reach the proxy.
// - gateway (GATEWAY_PORT, 3002): the proxy only, reached through the gateway
//   host. It has NO admin routes and never reads the admin session cookie.
// Caddy routes each host to its own port, so the split does not depend on the
// Host header.

// Caddy serves the admin API under /api (handle_path strips the prefix), so the
// docs page must load its spec from /api/openapi.json, not /openapi.json.
export const DOCS_SPEC_PUBLIC_URL = "/api/openapi.json";

/** Bun.serve limits for the admin listener: small JSON bodies only. */
export function adminServeOptions(cfg: Pick<typeof config, "adminMaxRequestBytes"> = config) {
  return { maxRequestBodySize: cfg.adminMaxRequestBytes };
}

// Headroom over PROXY_MAX_REQUEST_BYTES so the proxy's own streaming check (which
// answers with the forced gateway headers) is what normally rejects a large body.
const GATEWAY_BODY_HEADROOM_BYTES = 64 * 1024;

/** Bun.serve limits for the gateway listener, sized to the proxy's own body limit. */
export function gatewayServeOptions(cfg: Pick<typeof config, "proxyMaxRequestBytes"> = config) {
  return { maxRequestBodySize: cfg.proxyMaxRequestBytes + GATEWAY_BODY_HEADROOM_BYTES };
}

/**
 * Admin error handler. Unexpected errors are logged server-side with a request
 * id and answered with a fixed body, so no driver or stack message reaches the
 * client. Validation (422) and not-found keep Elysia's default shapes.
 */
export function adminErrorHandler({
  code,
  error,
  set,
  request
}: {
  code: unknown;
  error: unknown;
  set: { status?: number | string; headers: Record<string, string | number> };
  request: Request;
}) {
  if (code === "VALIDATION" || code === "NOT_FOUND") {
    return;
  }
  set.headers["cache-control"] = "no-store";
  if (code === "PARSE") {
    set.status = 400;
    return buildError("BAD_REQUEST", "Request body could not be parsed");
  }
  const requestId = crypto.randomUUID();
  let path = "";
  try {
    path = new URL(request.url).pathname;
  } catch {
    // Keep the log line even for an unparsable URL.
  }
  console.error(
    `admin error requestId=${requestId} code=${String(code)} method=${request.method} path=${path}`,
    loggableError(error)
  );
  set.status = 500;
  set.headers["x-request-id"] = requestId;
  return { code: "INTERNAL_ERROR", message: "Internal server error", requestId };
}

/**
 * Gate in front of every protected admin route. Returns an error body (and sets
 * the status) to refuse the request, or undefined to let it through.
 */
export function protectedRouteGate(context: Pick<ProtectedContext, "authUser" | "_authError" | "_authStatus" | "set">) {
  const { authUser, _authError, _authStatus, set } = context;
  if (!authUser) {
    set.status = _authStatus && _authStatus >= 400 ? _authStatus : 401;
    return _authError;
  }
  if (authUser.mustChangePassword) {
    set.status = 403;
    return buildError("PASSWORD_CHANGE_REQUIRED", "Change your password before continuing");
  }
  return undefined;
}

export function createAdminApp(options: { isReady: () => boolean; adminOrigin?: string; docsEnabled?: boolean }) {
  const adminOrigin = options.adminOrigin ?? config.adminOrigin;
  const docsEnabled = options.docsEnabled ?? config.docsEnabled;
  const app = new Elysia({ name: "admin-app" })
    .onError(adminErrorHandler)
    .use(
      cors({
        origin: adminOrigin,
        credentials: true,
        allowedHeaders: ["Content-Type", "Authorization", "X-Requested-With"],
        methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]
      })
    )
    // Fetch Metadata + CSRF checks, before routing, body parsing and
    // authentication. Registered after CORS so its Vary merges with CORS's.
    .onRequest(csrfGuard(adminOrigin))
    // Admin responses carry session-scoped data: never store them in any cache.
    .onRequest(({ set }) => {
      set.headers["cache-control"] = "no-store";
    });

  if (docsEnabled) {
    app.use(
      swagger({
        path: "/docs",
        specPath: "/openapi.json",
        // Default provider (Scalar). Its default spec URL is relative and breaks
        // at /api/docs/ (trailing slash); pin it to the public path.
        scalarConfig: { spec: { url: DOCS_SPEC_PUBLIC_URL } },
        documentation: {
          info: {
            title: "API Manager",
            version: "2.0.0",
            description: "Reverse proxy manager with RBAC and time-window access control"
          },
          components: {
            securitySchemes: {
              bearerAuth: { type: "http", scheme: "bearer" }
            }
          }
        }
      })
    );
  }

  return app
    .get("/", () => ({
      status: "ok",
      message: "API Manager backend is running",
      auth: "/auth/login",
      docs: "/docs"
    }), { response: { 200: RootResponse } })
    // Liveness: process is up and serving. Cheap, no dependencies.
    .get("/healthz", () => ({ status: "ok" }), { response: { 200: StatusResponse } })
    // Readiness: only "ready" once bootstrap finished AND the DB answers. Lets the
    // orchestrator hold traffic until the schema/seed work is done, distinct from
    // liveness (a slow first boot is not a crash).
    .get("/readyz", async ({ set }) => {
      if (!options.isReady()) {
        set.status = 503;
        return { status: "starting" };
      }
      try {
        await pool.query("SELECT 1");
        return { status: "ok" };
      } catch {
        set.status = 503;
        return { status: "db_unavailable" };
      }
    }, { response: { 200: StatusResponse, 503: StatusResponse } })
    // ── auth (public) ──────────────────────────────────────────────────────────
    .use(authPlugin)
    // ── protected routes ──────────────────────────────────────────────────────
    .use(authenticatePlugin)
    // Authoritative auth gate: `authenticatePlugin` derives `authUser`/`_authError`
    // but cannot itself abort. This guard short-circuits any request that failed
    // authentication BEFORE the handler runs, so a route that forgets its own
    // `if (!authUser)` check can never reach handler logic with a null user.
    // Per-route checks remain as defense-in-depth.
    // It also holds back every protected route while the account must change its
    // password; only /auth/me, /auth/password and /auth/logout stay open.
    .guard(
      {
        beforeHandle(context) {
          return protectedRouteGate(context as unknown as ProtectedContext);
        }
      },
      (group) =>
        group
          .use(orgsPlugin)
          .use(usersPlugin)
          .use(apisPlugin)
          .use(permissionsPlugin)
          .use(windowsPlugin)
          .use(reportsPlugin)
          .use(sessionsPlugin)
          .use(tokensPlugin)
          .use(lookupsPlugin)
          .use(auditPlugin)
    );
}

export function createGatewayApp(proxy: (context: ProxyContext) => unknown = handleProxy) {
  return (
    new Elysia({ name: "gateway-app" })
      // Every gateway response carries the forced headers, including Elysia's
      // own errors and unexpected 500s, not only what the proxy handler returns.
      .onRequest(({ set }) => {
        applyForcedProxyHeaders(set.headers as Record<string, string | number>);
      })
      .onError(({ code, error, set }) => {
        applyForcedProxyHeaders(set.headers as Record<string, string | number>);
        const status = code === "NOT_FOUND" ? 404 : code === "VALIDATION" || code === "PARSE" ? 400 : 500;
        set.status = status;
        console.error("gateway error", code, loggableError(error));
        return status === 404
          ? buildError("NOT_FOUND", "Not found")
          : status === 400
            ? buildError("BAD_REQUEST", "Bad request")
            : buildError("INTERNAL_ERROR", "Internal gateway error");
      })
      // parse: "none": the proxy streams the raw body itself (with the size
      // limit). Elysia must never consume it first.
      .all("/*", (context) => proxy(context as unknown as ProxyContext), { parse: "none" })
  );
}
