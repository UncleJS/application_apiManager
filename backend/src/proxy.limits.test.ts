// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
/**
 * Gateway limits with the real handler and a local upstream: concurrency cap,
 * loop guard, and an access-log failure that must not change the response.
 */
import { describe, expect, test } from "bun:test";
import { createGatewayApp } from "./app";
import {
  admissionLimit,
  createProxyHandler,
  LOOP_GUARD_HEADER,
  perClientLimit,
  PROXY_FORCED_RESPONSE_HEADERS,
  readBodyWithLimit,
  type ProxyDeps
} from "./proxy";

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

/** A request body that sends one byte and then stalls (a slowloris upload). */
function stalledBody(): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([97]));
    }
  });
}

// Tests pick the client address through a header instead of a real peer.
const byTestIp: Partial<ProxyDeps> = {
  clientIp: ({ headers }) => String(headers["x-test-ip"] ?? "unknown")
};

function post(path: string, ip: string, body: BodyInit | ReadableStream<Uint8Array>) {
  return new Request(`http://gw.localhost${path}`, {
    method: "POST",
    headers: { "x-test-ip": ip },
    body,
    duplex: "half"
  } as RequestInit);
}

async function waitFor(condition: () => boolean) {
  for (let tries = 0; tries < 200 && !condition(); tries += 1) {
    await Bun.sleep(5);
  }
}

describe("gateway slow uploads", () => {
  test("readBodyWithLimit gives up at the deadline", async () => {
    const started = Date.now();
    const read = readBodyWithLimit(post("/echo/a", "a", stalledBody()), 1024, 50);
    await expect(read).rejects.toThrow("REQUEST_TIMEOUT");
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test("a stalled body gets 408 REQUEST_TIMEOUT", async () => {
    const upstream = startUpstream(false);
    try {
      const app = gateway(upstream, { ...byTestIp, bodyTimeoutMs: () => 50 });
      const res = await app.handle(post("/echo/a", "198.51.100.1", stalledBody()));
      expect(res.status).toBe(408);
      expect((await res.json()).code).toBe("REQUEST_TIMEOUT");
      expectForcedHeaders(res);
      expect(upstream.seenGuard).toEqual([]);
    } finally {
      upstream.stop();
    }
  });

  test("uploads still in progress hold no global slot", async () => {
    const upstream = startUpstream(false);
    try {
      // One global slot; three slow uploaders from different addresses.
      const app = gateway(upstream, { ...byTestIp, maxConcurrency: () => 1, bodyTimeoutMs: () => 300 });
      const slow = [1, 2, 3].map((n) => app.handle(post("/echo/slow", `198.51.100.${n}`, stalledBody())));
      await Bun.sleep(20);
      const res = await app.handle(new Request("http://gw.localhost/echo/fast", { headers: { "x-test-ip": "203.0.113.9" } }));
      expect(res.status).toBe(200);
      for (const pending of slow) {
        expect((await pending).status).toBe(408);
      }
    } finally {
      upstream.stop();
    }
  });

  test("uploads still in progress count toward the overall admission cap", async () => {
    const upstream = startUpstream(false);
    try {
      expect(admissionLimit(64)).toBe(256);
      const app = gateway(upstream, { ...byTestIp, maxConcurrency: () => 1, bodyTimeoutMs: () => 300 });
      const slow = [1, 2, 3, 4].map((n) => app.handle(post("/echo/slow", `198.51.100.${n}`, stalledBody())));
      await Bun.sleep(20);
      const busy = await app.handle(new Request("http://gw.localhost/echo/fast", { headers: { "x-test-ip": "203.0.113.9" } }));
      expect(busy.status).toBe(503);
      expect((await busy.json()).code).toBe("PROXY_BUSY");
      for (const pending of slow) {
        expect((await pending).status).toBe(408);
      }
      // Admission is released once the uploads time out.
      const after = await app.handle(new Request("http://gw.localhost/echo/fast", { headers: { "x-test-ip": "203.0.113.9" } }));
      expect(after.status).toBe(200);
    } finally {
      upstream.stop();
    }
  });
});

describe("gateway per-client cap", () => {
  test("one client may hold at most a quarter of the slots", async () => {
    expect(perClientLimit(64)).toBe(16);
    expect(perClientLimit(16)).toBe(4);
    expect(perClientLimit(2)).toBe(1);
    expect(perClientLimit(1)).toBe(1);
  });

  test("a client at its cap gets 503 while others still get through", async () => {
    const upstream = startUpstream(true);
    try {
      const app = gateway(upstream, { ...byTestIp, maxConcurrency: () => 4 });
      const get = (ip: string) => app.handle(new Request("http://gw.localhost/echo/a", { headers: { "x-test-ip": ip } }));
      const first = get("2001:db8:1:2::1");
      await waitFor(() => upstream.seenGuard.length === 1);
      // Same /64, so the same client.
      const second = await get("2001:db8:1:2::ffff");
      expect(second.status).toBe(503);
      expect((await second.json()).code).toBe("PROXY_BUSY");
      expectForcedHeaders(second);

      const other = get("198.51.100.20");
      await waitFor(() => upstream.seenGuard.length === 2);
      expect(upstream.seenGuard).toHaveLength(2);

      upstream.release();
      expect((await first).status).toBe(200);
      expect((await other).status).toBe(200);
      // The client's slot is free again.
      expect((await get("2001:db8:1:2::1")).status).toBe(200);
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
