// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
/**
 * Gateway authentication with gateway API tokens and (deprecated) session
 * tokens, through the real handler against a local upstream. The database is
 * replaced by injected ProxyDeps.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { DateTime } from "luxon";
import { createGatewayApp } from "./app";
import { generateGatewayToken, type GatewayTokenRecord } from "./gatewayTokens";
import type { AccessLogEntry } from "./logging";
import { createProxyHandler, type ProxyDeps } from "./proxy";
import type { SessionUser } from "./sessions";

const sqlUtc = (dt: DateTime) => dt.toUTC().toFormat("yyyy-MM-dd HH:mm:ss");

let upstream: ReturnType<typeof Bun.serve>;
const seenAuth: (string | null)[] = [];

beforeAll(() => {
  upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      seenAuth.push(req.headers.get("authorization"));
      return Response.json({ ok: true });
    }
  });
});

afterAll(() => upstream.stop(true));

type Setup = {
  apiId?: number;
  isPublic?: 0 | 1;
  apiOrg?: number;
  scopes?: number[];
  record?: Partial<GatewayTokenRecord>;
  assigned?: boolean;
  acceptSessions?: boolean;
  session?: Partial<SessionUser> | null;
};

function harness(setup: Setup = {}) {
  const generated = generateGatewayToken();
  const logged: AccessLogEntry[] = [];
  const touched: number[] = [];
  const tokenRecord: GatewayTokenRecord = {
    id: 41,
    user_id: 5,
    organization_id: 2,
    token_hash: generated.hash,
    expires_utc: sqlUtc(DateTime.utc().plus({ days: 1 })),
    revoked_utc: null,
    last_used_utc: null,
    username: "alice",
    role: "user",
    status: "active",
    user_organization_id: 2,
    organization_status: "active",
    must_change_password: 0,
    ...setup.record
  };
  const apiId = setup.apiId ?? 10;
  const deps: Partial<ProxyDeps> = {
    getMatchingApi: async () => ({
      id: apiId,
      organization_id: setup.apiOrg ?? 2,
      name: "echo",
      base_path: "/echo",
      target_url: `http://127.0.0.1:${upstream.port}/upstream`,
      is_public: setup.isPublic ?? 0,
      is_enabled: 1,
      always_on: 1
    }),
    organizationIsActive: async () => true,
    logAccess: async (entry) => {
      logged.push(entry);
    },
    assertSafeTargetUrl: async () => ({ ok: true as const, address: "127.0.0.1", family: 4 as const }),
    loadGatewayToken: async (prefix) => (prefix === generated.prefix ? tokenRecord : null),
    tokenScopeIncludes: async (tokenId, id) => tokenId === tokenRecord.id && (setup.scopes ?? [apiId]).includes(id),
    touchGatewayToken: async (id) => {
      touched.push(id);
    },
    isWithinWindows: async () => true,
    isAssigned: async () => setup.assigned ?? true,
    acceptSessionTokens: () => setup.acceptSessions ?? true,
    loadSession: async () =>
      setup.session === null
        ? null
        : {
            session_id: 1,
            user_id: 5,
            username: "alice",
            organization_id: 2,
            role: "user",
            status: "active",
            organization_status: "active",
            must_change_password: 0,
            last_activity_utc: sqlUtc(DateTime.utc()),
            expires_at_utc: sqlUtc(DateTime.utc().plus({ hours: 1 })),
            revoked_at_utc: null,
            ...setup.session
          },
    revokeSession: async () => {},
    touchSession: async () => {}
  };
  const app = createGatewayApp(createProxyHandler(deps));
  const call = (token?: string) =>
    app.handle(new Request("http://gw.localhost/echo/x", { headers: token ? { authorization: `Bearer ${token}` } : {} }));
  return { app, call, token: generated.token, prefix: generated.prefix, logged, touched };
}

async function expectDenied(res: Response, status: number, code: string) {
  expect(res.status).toBe(status);
  expect((await res.json()).code).toBe(code);
}

describe("gateway API tokens on the gateway", () => {
  test("a valid token in scope reaches the upstream; the log has the token id, not the secret", async () => {
    const h = harness();
    const errors: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    };
    try {
      const res = await h.call(h.token);
      expect(res.status).toBe(200);
    } finally {
      console.error = original;
    }
    expect(h.logged).toHaveLength(1);
    expect(h.logged[0]).toMatchObject({ status: 200, userId: 5, gatewayTokenId: 41 });
    expect(JSON.stringify(h.logged)).not.toContain(h.token);
    expect(JSON.stringify(h.logged)).not.toContain(h.token.slice(18));
    expect(errors.join("\n")).not.toContain(h.token.slice(18));
    expect(h.touched).toEqual([41]);
  });

  test("a recently used token is not touched again", async () => {
    const h = harness({ record: { last_used_utc: sqlUtc(DateTime.utc().minus({ seconds: 10 })) } });
    expect((await h.call(h.token)).status).toBe(200);
    expect(h.touched).toEqual([]);
  });

  test("an API outside the token's scope is 403 TOKEN_SCOPE_DENIED, even a public one", async () => {
    const h = harness({ scopes: [99], isPublic: 1 });
    await expectDenied(await h.call(h.token), 403, "TOKEN_SCOPE_DENIED");
    expect(h.logged[0]).toMatchObject({ denyReasonCode: "TOKEN_SCOPE_DENIED", gatewayTokenId: 41 });
  });

  test("a global admin's token is still limited to its scope", async () => {
    const h = harness({ scopes: [99], record: { role: "global_admin" } });
    await expectDenied(await h.call(h.token), 403, "TOKEN_SCOPE_DENIED");
  });

  test("scope does not widen the owner's access: an unassigned API is refused", async () => {
    const h = harness({ assigned: false });
    await expectDenied(await h.call(h.token), 403, "USER_NOT_ASSIGNED_TO_API");
  });

  test("a denied request leaves last_used_UTC alone; only an allowed one touches it", async () => {
    for (const h of [harness({ scopes: [99] }), harness({ assigned: false }), harness({ apiOrg: 3 })]) {
      expect((await h.call(h.token)).status).toBe(403);
      expect(h.touched).toEqual([]);
    }
    const ok = harness();
    expect((await ok.call(ok.token)).status).toBe(200);
    expect(ok.touched).toEqual([41]);
  });

  test("an API of another org is refused even when in scope", async () => {
    const h = harness({ apiOrg: 3 });
    await expectDenied(await h.call(h.token), 403, "USER_ORG_MISMATCH");
  });

  test("revoked and expired tokens are 401", async () => {
    const revoked = harness({ record: { revoked_utc: sqlUtc(DateTime.utc().minus({ minutes: 1 })) } });
    await expectDenied(await revoked.call(revoked.token), 401, "TOKEN_REVOKED");
    expect(revoked.logged[0]).toMatchObject({ denyReasonCode: "TOKEN_REVOKED", gatewayTokenId: 41 });
    const expired = harness({ record: { expires_utc: sqlUtc(DateTime.utc().minus({ seconds: 1 })) } });
    await expectDenied(await expired.call(expired.token), 401, "TOKEN_EXPIRED");
  });

  test("an archived owner or org stops the token", async () => {
    const user = harness({ record: { status: "archived" } });
    await expectDenied(await user.call(user.token), 403, "USER_ARCHIVED");
    const org = harness({ record: { organization_status: "archived" } });
    await expectDenied(await org.call(org.token), 403, "ORG_ARCHIVED");
  });

  test("a wrong secret, an unknown prefix or a malformed token is 401 INVALID_TOKEN", async () => {
    const h = harness();
    const last = h.token.at(-1) === "A" ? "B" : "A";
    await expectDenied(await h.call(`${h.token.slice(0, -1)}${last}`), 401, "INVALID_TOKEN");
    await expectDenied(await h.call(generateGatewayToken().token), 401, "INVALID_TOKEN");
    await expectDenied(await h.call(`${h.prefix}_short`), 401, "INVALID_TOKEN");
    expect(h.touched).toEqual([]);
  });

  test("a gateway token works with GATEWAY_ACCEPT_SESSION_TOKENS off", async () => {
    const h = harness({ acceptSessions: false });
    expect((await h.call(h.token)).status).toBe(200);
  });
});

describe("session tokens on the gateway (deprecated)", () => {
  const sessionToken = "s".repeat(43);

  test("accepted while GATEWAY_ACCEPT_SESSION_TOKENS is on", async () => {
    const h = harness({ acceptSessions: true });
    const res = await h.call(sessionToken);
    expect(res.status).toBe(200);
    expect(h.logged[0]).toMatchObject({ userId: 5, gatewayTokenId: null });
  });

  test("refused with 401 SESSION_TOKEN_NOT_ACCEPTED when it is off", async () => {
    const h = harness({ acceptSessions: false });
    await expectDenied(await h.call(sessionToken), 401, "SESSION_TOKEN_NOT_ACCEPTED");
    expect(h.logged[0]).toMatchObject({ denyReasonCode: "SESSION_TOKEN_NOT_ACCEPTED" });
  });

  test("an unknown session token is still 401 INVALID_TOKEN", async () => {
    const h = harness({ session: null });
    await expectDenied(await h.call(sessionToken), 401, "INVALID_TOKEN");
  });
});
