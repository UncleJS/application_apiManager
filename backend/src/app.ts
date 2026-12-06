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
import { lookupsPlugin } from "./routes/lookups";
import { authenticatePlugin } from "./middleware/authenticate";
import { csrfGuard } from "./middleware/csrf";
import { applyForcedProxyHeaders, handleProxy, type ProxyContext } from "./proxy";
import { buildError } from "./utils/errors";
import type { ProtectedContext } from "./types/http";
import { pool } from "./db/client";
import { RootResponse, StatusResponse } from "./schemas/responses";

// Two listeners, two apps:
// - admin (PORT, 3001): the management API only, reached through the admin
//   host's /api. It has NO catch-all, so nothing here can reach the proxy.
// - gateway (GATEWAY_PORT, 3002): the proxy only, reached through the gateway
//   host. It has NO admin routes and never reads the admin session cookie.
// Caddy routes each host to its own port, so the split does not depend on the
// Host header.

export function createAdminApp(options: { isReady: () => boolean; adminOrigin?: string }) {
  const adminOrigin = options.adminOrigin ?? config.adminOrigin;
  const app = new Elysia({ name: "admin-app" }).use(
    cors({
      origin: adminOrigin,
      credentials: true,
      allowedHeaders: ["Content-Type", "Authorization", "X-Requested-With"],
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]
    })
  )
    // Fetch Metadata + CSRF checks, before routing, body parsing and
    // authentication. Registered after CORS so its Vary merges with CORS's.
    .onRequest(csrfGuard(adminOrigin));

  if (config.docsEnabled) {
    app.use(
      swagger({
        path: "/docs",
        specPath: "/openapi.json",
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
    // Per-route checks remain as defense-in-depth. The status (401/403) is
    // already set by the derive.
    .guard(
      {
        beforeHandle(context) {
          const { authUser, _authError, set } = context as unknown as ProtectedContext;
          if (!authUser) {
            if (!set.status || Number(set.status) < 400) {
              set.status = 401;
            }
            return _authError;
          }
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
          .use(lookupsPlugin)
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
        console.error("gateway error", code, error);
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
