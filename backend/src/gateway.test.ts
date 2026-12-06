// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { describe, expect, test } from "bun:test";
import { createAdminApp, createGatewayApp } from "./app";
import {
  applyForcedProxyHeaders,
  buildProxyResponseHeaders,
  gatewayBearerToken,
  gatewayLoginRedirect,
  PROXY_FORCED_RESPONSE_HEADERS,
  createProxyHandler,
  type ProxyContext,
  type ProxyDeps
} from "./proxy";
import { checkAdminRequest } from "./middleware/csrf";
import { buildSessionCookie, clearSessionCookie, SESSION_COOKIE } from "./sessions";

const ADMIN_ORIGIN = "https://admin.localhost:1100";
const FORCED_CSP = "sandbox; default-src 'none'; frame-ancestors 'none'";

function adminApp() {
  return createAdminApp({ isReady: () => true, adminOrigin: ADMIN_ORIGIN });
}

// A stand-in for handleProxy that records every call; no DB, no network.
function stubGateway() {
  const calls: string[] = [];
  const stub = async (context: ProxyContext) => {
    calls.push(new URL(context.request.url).pathname);
    applyForcedProxyHeaders(context.set.headers);
    return { proxied: true };
  };
  return { app: createGatewayApp(stub), calls };
}

describe("proxied response headers", () => {
  test("forces sandbox CSP, nosniff and CORP and drops dangerous upstream headers", () => {
    const upstream = new Headers({
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      ETag: '"abc"',
      "Content-Security-Policy": "default-src *",
      "Content-Security-Policy-Report-Only": "default-src *",
      "X-Content-Type-Options": "sniff-please",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Credentials": "true",
      "Cross-Origin-Opener-Policy": "unsafe-none",
      "Cross-Origin-Embedder-Policy": "require-corp",
      "Cross-Origin-Resource-Policy": "cross-origin",
      "Service-Worker-Allowed": "/",
      "Clear-Site-Data": '"*"',
      Refresh: "0; url=https://evil.example",
      Link: "<https://evil.example/sw.js>; rel=serviceworker",
      "Set-Cookie": "__Host-api_manager_session=evil; Path=/; Secure",
      Connection: "keep-alive",
      "Keep-Alive": "timeout=5",
      "Transfer-Encoding": "chunked",
      Upgrade: "h2c",
      "Proxy-Authenticate": "Basic",
      NEL: "{\"report_to\":\"x\",\"max_age\":1}",
      "Report-To": "{\"group\":\"x\"}",
      "Reporting-Endpoints": "x=\"https://evil.example/r\"",
      "Alt-Svc": "h3=\":443\"",
      "Accept-CH": "Sec-CH-UA-Model",
      "Critical-CH": "Sec-CH-UA-Model",
      "Strict-Transport-Security": "max-age=63072000; includeSubDomains"
    });

    const headers = buildProxyResponseHeaders(upstream);

    expect(headers["content-security-policy"]).toBe(FORCED_CSP);
    expect(headers["x-content-type-options"]).toBe("nosniff");
    expect(headers["cross-origin-resource-policy"]).toBe("same-origin");
    expect(headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(headers["cache-control"]).toBe("no-store");
    expect(headers["etag"]).toBe('"abc"');

    const names = Object.keys(headers);
    for (const dropped of [
      "content-security-policy-report-only",
      "access-control-allow-origin",
      "access-control-allow-credentials",
      "cross-origin-opener-policy",
      "cross-origin-embedder-policy",
      "service-worker-allowed",
      "clear-site-data",
      "refresh",
      "link",
      "set-cookie",
      "connection",
      "keep-alive",
      "transfer-encoding",
      "upgrade",
      "proxy-authenticate",
      "nel",
      "report-to",
      "reporting-endpoints",
      "alt-svc",
      "accept-ch",
      "critical-ch",
      "strict-transport-security"
    ]) {
      expect(names).not.toContain(dropped);
    }
  });

  test("forced headers also land on gateway error and redirect responses", () => {
    const set: Record<string, string | number> = {
      "Access-Control-Allow-Origin": "*",
      "Set-Cookie": "x=1",
      Location: "https://admin.localhost:1100/login"
    };
    applyForcedProxyHeaders(set);
    expect(set).toEqual({ Location: "https://admin.localhost:1100/login", ...PROXY_FORCED_RESPONSE_HEADERS });
  });

  test("HTML login redirect points at the admin host", () => {
    expect(gatewayLoginRedirect(ADMIN_ORIGIN)).toBe("https://admin.localhost:1100/login");
    expect(gatewayLoginRedirect(`${ADMIN_ORIGIN}/`)).toBe("https://admin.localhost:1100/login");
  });

  test("gateway auth is bearer-only", () => {
    expect(gatewayBearerToken("Bearer abc")).toBe("abc");
    expect(gatewayBearerToken(undefined)).toBeUndefined();
    expect(gatewayBearerToken("Basic abc")).toBeUndefined();
    expect(gatewayBearerToken("Bearer ")).toBeUndefined();
  });
});

describe("listener separation", () => {
  test("admin routes are not reachable on the gateway listener", async () => {
    const { app, calls } = stubGateway();
    for (const path of ["/users", "/auth/login", "/auth/me", "/orgs", "/healthz", "/docs"]) {
      const res = await app.handle(new Request(`http://gw.localhost${path}`));
      expect(await res.json()).toEqual({ proxied: true });
      expect(res.headers.get("content-security-policy")).toBe(FORCED_CSP);
    }
    const post = await app.handle(
      new Request("http://gw.localhost/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "global-admin", password: "x" })
      })
    );
    expect(await post.json()).toEqual({ proxied: true });
    expect(post.headers.get("set-cookie")).toBeNull();
    expect(calls).toEqual(["/users", "/auth/login", "/auth/me", "/orgs", "/healthz", "/docs", "/auth/login"]);
  });

  test("the proxy is not reachable on the admin listener", async () => {
    const app = adminApp();
    const res = await app.handle(new Request("http://admin.localhost/acme/orders/v1"));
    expect(res.status).toBe(404);
    const body = await res.text();
    expect(body).not.toContain("API_NOT_FOUND");
    expect(res.headers.get("content-security-policy")).toBeNull();
  });

  test("admin routes still answer on the admin listener", async () => {
    const app = adminApp();
    const health = await app.handle(new Request("http://admin.localhost/healthz"));
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: "ok" });

    const users = await app.handle(new Request("http://admin.localhost/users"));
    expect(users.status).toBe(401);
    expect((await users.json()).code).toBe("AUTH_REQUIRED");
  });
});

describe("CSRF on the admin listener", () => {
  test("rejects a cross-site POST before authentication", async () => {
    const res = await adminApp().handle(
      new Request("http://admin.localhost/auth/logout", {
        method: "POST",
        headers: {
          "sec-fetch-site": "cross-site",
          origin: "https://evil.example",
          "x-requested-with": "XMLHttpRequest"
        }
      })
    );
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("CROSS_SITE_REQUEST");
    expect(res.headers.get("vary")).toContain("Sec-Fetch-Site");
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  test("rejects a same-site POST (the gateway host is same-site)", () => {
    const req = new Request("http://admin.localhost/orgs", {
      method: "POST",
      headers: { "sec-fetch-site": "same-site", "x-requested-with": "XMLHttpRequest", "content-type": "application/json" },
      body: "{}"
    });
    expect(checkAdminRequest(req, ADMIN_ORIGIN)?.error.code).toBe("CROSS_SITE_REQUEST");
  });

  test("rejects a plain form POST without the custom header", async () => {
    const res = await adminApp().handle(
      new Request("http://admin.localhost/orgs/1/archive", { method: "POST" })
    );
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("CSRF_HEADER_REQUIRED");
  });

  test("rejects a non-JSON body", () => {
    const req = new Request("http://admin.localhost/auth/login", {
      method: "POST",
      headers: {
        "sec-fetch-site": "same-origin",
        origin: ADMIN_ORIGIN,
        "x-requested-with": "XMLHttpRequest",
        "content-type": "application/x-www-form-urlencoded",
        // A real HTTP request carries the length; the Request constructor does not add it.
        "content-length": "21"
      },
      body: "username=a&password=b"
    });
    expect(checkAdminRequest(req, ADMIN_ORIGIN)?.status).toBe(415);
  });

  test("rejects a mismatched Origin even without Sec-Fetch-Site", () => {
    const req = new Request("http://admin.localhost/auth/logout", {
      method: "POST",
      headers: { origin: "https://gw.localhost:1101", "x-requested-with": "XMLHttpRequest" }
    });
    expect(checkAdminRequest(req, ADMIN_ORIGIN)?.error.code).toBe("ORIGIN_MISMATCH");
  });

  test("rejects a cross-site GET of the admin API", () => {
    const req = new Request("http://admin.localhost/users", { headers: { "sec-fetch-site": "cross-site" } });
    expect(checkAdminRequest(req, ADMIN_ORIGIN)?.status).toBe(403);
  });

  test("allows a same-origin JSON POST", async () => {
    const res = await adminApp().handle(
      new Request("http://admin.localhost/auth/logout", {
        method: "POST",
        headers: {
          "sec-fetch-site": "same-origin",
          origin: ADMIN_ORIGIN,
          "x-requested-with": "XMLHttpRequest",
          "content-type": "application/json"
        }
      })
    );
    // The CSRF guard lets it through and the logout handler runs. (Without a
    // session the global authenticate derive leaves status 401, as before.)
    expect([403, 415]).not.toContain(res.status);
    expect(await res.json()).toEqual({ ok: true });
    // CORS's `Vary: Origin` and the CSRF guard's Sec-Fetch-Site are merged.
    expect(res.headers.get("vary")).toBe("Origin, Sec-Fetch-Site");
    expect(res.headers.get("set-cookie")).toContain(`${SESSION_COOKIE}=;`);
  });

  test("allows a non-browser JSON client that sends the custom header", () => {
    const req = new Request("http://admin.localhost/auth/login", {
      method: "POST",
      headers: { "x-requested-with": "curl", "content-type": "application/json; charset=utf-8" },
      body: "{}"
    });
    expect(checkAdminRequest(req, ADMIN_ORIGIN)).toBeNull();
  });

  test("allows same-origin and top-level GETs", () => {
    for (const site of ["same-origin", "none"]) {
      const req = new Request("http://admin.localhost/users", { headers: { "sec-fetch-site": site } });
      expect(checkAdminRequest(req, ADMIN_ORIGIN)).toBeNull();
    }
    expect(checkAdminRequest(new Request("http://admin.localhost/healthz"), ADMIN_ORIGIN)).toBeNull();
  });
});

describe("session cookie", () => {
  function attributes(cookie: string) {
    const [pair, ...attrs] = cookie.split(";").map((part) => part.trim());
    return { pair, attrs: attrs.map((a) => a.toLowerCase()) };
  }

  test("uses the __Host- prefix with Secure, Path=/, HttpOnly, SameSite=Strict and no Domain", () => {
    expect(SESSION_COOKIE).toBe("__Host-api_manager_session");
    const { pair, attrs } = attributes(buildSessionCookie("tok", 10800));
    expect(pair).toBe("__Host-api_manager_session=tok");
    expect(attrs).toContain("secure");
    expect(attrs).toContain("path=/");
    expect(attrs).toContain("httponly");
    expect(attrs).toContain("samesite=strict");
    expect(attrs).toContain("max-age=10800");
    expect(attrs.some((a) => a.startsWith("domain"))).toBe(false);
  });

  test("clearing keeps the same name and attributes", () => {
    const { pair, attrs } = attributes(clearSessionCookie());
    expect(pair).toBe("__Host-api_manager_session=");
    expect(attrs).toContain("max-age=0");
    expect(attrs).toContain("secure");
    expect(attrs).toContain("path=/");
  });
});

// The REAL proxy handler behind the real gateway app, against a local upstream
// stub. Only the DB lookups, access logging and the private-address guard are
// replaced (the stub listens on loopback, which the guard rightly refuses).
describe("gateway request bodies (real handleProxy)", () => {
  type Seen = { method: string; body: string; contentType: string | null };

  async function withUpstream(run: (ctx: { app: ReturnType<typeof createGatewayApp>; seen: Seen[]; logged: number[] }) => Promise<void>, maxRequestBytes = 1024) {
    const seen: Seen[] = [];
    const logged: number[] = [];
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        seen.push({ method: req.method, body: await req.text(), contentType: req.headers.get("content-type") });
        return new Response(JSON.stringify({ echoed: true }), {
          headers: {
            "content-type": "application/json",
            "set-cookie": "evil=1; Path=/",
            "strict-transport-security": "max-age=63072000",
            nel: "{}"
          }
        });
      }
    });
    const deps: Partial<ProxyDeps> = {
      getMatchingApi: async () => ({
        id: 1,
        organization_id: 1,
        name: "echo",
        base_path: "/echo",
        target_url: `http://127.0.0.1:${upstream.port}/upstream`,
        is_public: 1,
        is_enabled: 1,
        always_on: 1
      }),
      organizationIsActive: async () => true,
      logAccess: (async (entry: { status: number }) => {
        logged.push(entry.status);
      }) as unknown as ProxyDeps["logAccess"],
      assertSafeTargetUrl: async () => ({ ok: true as const, address: "127.0.0.1", family: 4 as const }),
      maxRequestBytes: () => maxRequestBytes
    };
    try {
      await run({ app: createGatewayApp(createProxyHandler(deps)), seen, logged });
    } finally {
      upstream.stop(true);
    }
  }

  test("forwards a JSON POST body to the upstream byte for byte", async () => {
    await withUpstream(async ({ app, seen }) => {
      const payload = JSON.stringify({ order: 42, note: "héllo", items: [1, 2, 3] });
      const res = await app.handle(
        new Request("http://gw.localhost/echo/orders", {
          method: "POST",
          headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) },
          body: payload
        })
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ echoed: true });
      expect(seen).toHaveLength(1);
      expect(seen[0].method).toBe("POST");
      expect(seen[0].body).toBe(payload);
      expect(seen[0].contentType).toBe("application/json");
      expect(res.headers.get("content-security-policy")).toBe(FORCED_CSP);
      expect(res.headers.get("set-cookie")).toBeNull();
      expect(res.headers.get("strict-transport-security")).toBeNull();
      expect(res.headers.get("nel")).toBeNull();
    });
  });

  test("forwards a PUT body that is not JSON unchanged", async () => {
    await withUpstream(async ({ app, seen }) => {
      const res = await app.handle(
        new Request("http://gw.localhost/echo/blob", {
          method: "PUT",
          headers: { "content-type": "text/plain" },
          body: "raw bytes, {not json"
        })
      );
      expect(res.status).toBe(200);
      expect(seen[0].body).toBe("raw bytes, {not json");
    });
  });

  test("rejects an oversized body with 413 REQUEST_TOO_LARGE and never calls upstream", async () => {
    await withUpstream(async ({ app, seen, logged }) => {
      const res = await app.handle(
        new Request("http://gw.localhost/echo/orders", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ blob: "x".repeat(4096) })
        })
      );
      expect(res.status).toBe(413);
      expect((await res.json()).code).toBe("REQUEST_TOO_LARGE");
      expect(res.headers.get("content-security-policy")).toBe(FORCED_CSP);
      expect(seen).toHaveLength(0);
      expect(logged).toEqual([413]);
    }, 64);
  });
});

describe("forced headers on every gateway response", () => {
  test("an unexpected handler error is a 500 that still carries the forced headers", async () => {
    const app = createGatewayApp(async () => {
      throw new Error("boom");
    });
    const res = await app.handle(new Request("http://gw.localhost/anything"));
    expect(res.status).toBe(500);
    expect((await res.json()).code).toBe("INTERNAL_ERROR");
    for (const [name, value] of Object.entries(PROXY_FORCED_RESPONSE_HEADERS)) {
      expect(res.headers.get(name)).toBe(value);
    }
  });

  test("a handler that forgets the headers still gets them", async () => {
    const app = createGatewayApp(async () => ({ plain: true }));
    const res = await app.handle(new Request("http://gw.localhost/anything"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe(FORCED_CSP);
    expect(res.headers.get("cross-origin-resource-policy")).toBe("same-origin");
  });
});
