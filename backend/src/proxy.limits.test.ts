/**
 * Gateway limits with the real handler and a local upstream: concurrency cap,
 * loop guard, and an access-log failure that must not change the response.
 */
import { describe, expect, test } from "bun:test";
import { createGatewayApp } from "./app";
import { createProxyHandler, LOOP_GUARD_HEADER, PROXY_FORCED_RESPONSE_HEADERS, type ProxyDeps } from "./proxy";

type Upstream = { port: number; seenGuard: (string | null)[]; release: () => void; stop: () => void };

function startUpstream(holdRequests: boolean): Upstream {
  const seenGuard: (string | null)[] = [];
  let releaseAll: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    releaseAll = resolve;
  });
  if (!holdRequests) {
    releaseAll();
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      seenGuard.push(req.headers.get(LOOP_GUARD_HEADER));
      await gate;
      return Response.json({ ok: true });
    }
  });
  return { port: server.port as number, seenGuard, release: releaseAll, stop: () => server.stop(true) };
}

function gateway(upstream: Upstream, overrides: Partial<ProxyDeps> = {}) {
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
    logAccess: async () => {},
    assertSafeTargetUrl: async () => ({ ok: true as const, address: "127.0.0.1", family: 4 as const }),
    ...overrides
  };
  return createGatewayApp(createProxyHandler(deps));
}

function expectForcedHeaders(res: Response) {
  for (const [name, value] of Object.entries(PROXY_FORCED_RESPONSE_HEADERS)) {
    expect(res.headers.get(name)).toBe(value);
  }
}

describe("gateway concurrency limit", () => {
  test("a request over the limit gets 503 PROXY_BUSY with the forced headers", async () => {
    const upstream = startUpstream(true);
    try {
      const app = gateway(upstream, { maxConcurrency: () => 1 });
      const first = app.handle(new Request("http://gw.localhost/echo/a"));
      // Wait until the first request is held at the upstream.
      for (let tries = 0; tries < 100 && upstream.seenGuard.length === 0; tries += 1) {
        await Bun.sleep(5);
      }
      const second = await app.handle(new Request("http://gw.localhost/echo/b"));
      expect(second.status).toBe(503);
      expect((await second.json()).code).toBe("PROXY_BUSY");
      expect(second.headers.get("retry-after")).toBe("1");
      expectForcedHeaders(second);

      upstream.release();
      expect((await first).status).toBe(200);
      // The slot is free again.
      const third = await app.handle(new Request("http://gw.localhost/echo/c"));
      expect(third.status).toBe(200);
    } finally {
      upstream.release();
      upstream.stop();
    }
  });
});

describe("gateway loop guard", () => {
  test("upstream requests carry the guard header", async () => {
    const upstream = startUpstream(false);
    try {
      const res = await gateway(upstream).handle(new Request("http://gw.localhost/echo/a"));
      expect(res.status).toBe(200);
      expect(upstream.seenGuard).toEqual(["1"]);
    } finally {
      upstream.stop();
    }
  });

  test("an incoming request with the guard header is refused before any lookup", async () => {
    const upstream = startUpstream(false);
    let lookups = 0;
    try {
      const res = await gateway(upstream, {
        getMatchingApi: async () => {
          lookups += 1;
          return null;
        }
      }).handle(new Request("http://gw.localhost/echo/a", { headers: { [LOOP_GUARD_HEADER]: "1" } }));
      expect(res.status).toBe(508);
      expect((await res.json()).code).toBe("LOOP_DETECTED");
      expectForcedHeaders(res);
      expect(lookups).toBe(0);
      expect(upstream.seenGuard).toEqual([]);
    } finally {
      upstream.stop();
    }
  });
});

describe("access log failures", () => {
  test("a failing access-log write does not change the proxied response", async () => {
    const upstream = startUpstream(false);
    const originalError = console.error;
    console.error = () => {};
    try {
      const res = await gateway(upstream, {
        logAccess: async () => {
          throw new Error("ER_DATA_TOO_LONG");
        }
      }).handle(new Request("http://gw.localhost/echo/a"));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
    } finally {
      console.error = originalError;
      upstream.stop();
    }
  });
});
