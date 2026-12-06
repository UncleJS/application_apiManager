import { describe, expect, test } from "bun:test";
import { createAdminApp, createGatewayApp } from "./app";
import {
  applyForcedProxyHeaders,
  buildProxyResponseHeaders,
  gatewayBearerToken,
  gatewayLoginRedirect,
  PROXY_FORCED_RESPONSE_HEADERS,
  type handleProxy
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
  const stub = (async (context: Parameters<typeof handleProxy>[0]) => {
    calls.push(new URL(context.request.url).pathname);
    applyForcedProxyHeaders(context.set.headers);
    return { proxied: true };
  }) as unknown as typeof handleProxy;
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
      "Proxy-Authenticate": "Basic"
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
      "proxy-authenticate"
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
