// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
/**
 * Unit tests for the backend hardening pieces that need no database: password
 * hashing, config validation, the admin error handler and route gate, serve
 * limits, client address, log truncation, session helpers, bootstrap and the
 * per-connection time zone.
 */
import { describe, expect, test } from "bun:test";
import { DateTime } from "luxon";
import {
  bcryptInput,
  hashPassword,
  MAX_PASSWORD_BYTES,
  needsRehash,
  normalizeBcryptPrefix,
  passwordTooLong,
  verifyAgainstDummy,
  verifyPassword
} from "./auth";
import { bootstrapPasswordProblem, config, configWarnings, strictIntEnv, validateConfig, type AppConfig } from "./config";
import { adminServeOptions, createAdminApp, gatewayServeOptions, protectedRouteGate } from "./app";
import { clientIpFrom } from "./utils/clientIp";
import { truncateChars } from "./utils/text";
import { ACCESS_LOG_PATH_MAX, fitAccessLogText } from "./logging";
import { sessionAccountBlock, shouldTouchSession, type SessionUser } from "./sessions";
import { BOOTSTRAP_USERNAME, ensureBootstrapAdmin, type BootstrapDeps } from "./bootstrap";
import { applySessionTimeZone, SESSION_TIME_ZONE_SQL } from "./db/timezone";

const ADMIN_ORIGIN = "https://admin.localhost:1100";

// ── password hashing ──────────────────────────────────────────────────────────
describe("password hashing", () => {
  // Made with bcryptjs (the previous library) for "legacy-password-123".
  const LEGACY_PASSWORD = "legacy-password-123";
  const LEGACY_2A_COST10 = "$2a$10$oniHsyGVHzq1XNfnD66zEOBJaCugqYUflhopY9NBtQodBc3YPGEVG";
  const LEGACY_2A_COST4 = "$2a$04$41MVL5xkHRjh3NRdl5K5memMYdCd3grK6LUBe.jkpfyhbs2GSulxi";

  test("existing bcryptjs $2a$ hashes still verify", async () => {
    expect(await verifyPassword(LEGACY_PASSWORD, LEGACY_2A_COST10)).toBe(true);
    expect(await verifyPassword(LEGACY_PASSWORD, LEGACY_2A_COST4)).toBe(true);
    expect(await verifyPassword("wrong-password", LEGACY_2A_COST10)).toBe(false);
  });

  test("the same hashes with a $2b$ or $2y$ prefix verify", async () => {
    expect(await verifyPassword(LEGACY_PASSWORD, LEGACY_2A_COST10.replace("$2a$", "$2b$"))).toBe(true);
    expect(await verifyPassword(LEGACY_PASSWORD, LEGACY_2A_COST4.replace("$2a$", "$2y$"))).toBe(true);
  });

  test("the bcrypt prefix is normalized for Bun", () => {
    expect(normalizeBcryptPrefix("$2a$10$abc")).toBe("$2b$10$abc");
    expect(normalizeBcryptPrefix("$2y$10$abc")).toBe("$2b$10$abc");
    expect(normalizeBcryptPrefix("$2b$10$abc")).toBe("$2b$10$abc");
    expect(normalizeBcryptPrefix("$argon2id$v=19")).toBe("$argon2id$v=19");
  });

  test("new hashes are bcrypt cost 12 and verify", async () => {
    const hash = await hashPassword("a-new-password-1");
    expect(hash).toMatch(/^\$2[aby]\$12\$/);
    expect(await verifyPassword("a-new-password-1", hash)).toBe(true);
    expect(await verifyPassword("a-new-password-2", hash)).toBe(false);
  });

  test("a malformed stored hash fails closed instead of throwing", async () => {
    expect(await verifyPassword("anything", "not-a-hash")).toBe(false);
    expect(await verifyPassword("anything", "")).toBe(false);
  });

  test("the dummy compare resolves for any input", async () => {
    await expect(verifyAgainstDummy("x".repeat(200))).resolves.toBeUndefined();
  });

  test("passwords are limited to 72 bytes, not 72 characters", () => {
    expect(passwordTooLong("a".repeat(MAX_PASSWORD_BYTES))).toBeNull();
    expect(passwordTooLong("a".repeat(MAX_PASSWORD_BYTES + 1))).not.toBeNull();
    // 25 three-byte characters: 25 characters, 75 bytes.
    expect(passwordTooLong("€".repeat(25))).not.toBeNull();
    expect(passwordTooLong("€".repeat(24))).toBeNull();
  });

  test("bcrypt input is cut to the first 72 UTF-8 bytes, like bcryptjs", async () => {
    expect(bcryptInput("short")).toBe("short");
    const long = "ü".repeat(40); // 80 bytes
    const cut = bcryptInput(long);
    expect(cut).toBeInstanceOf(Uint8Array);
    expect((cut as Uint8Array).length).toBe(72);
    // Only the first 72 bytes count, so a different tail still matches.
    const hash = await hashPassword(long);
    expect(await verifyPassword("ü".repeat(36) + "different tail", hash)).toBe(true);
    expect(await verifyPassword("ü".repeat(35), hash)).toBe(false);
  });

  test("only $2b$ cost-12 hashes are left alone on login", () => {
    expect(needsRehash("$2b$12$abcdefghijklmnopqrstuuabcdefghijklmnopqrstuvwxyz01234")).toBe(false);
    expect(needsRehash("$2a$12$abcdefghijklmnopqrstuuabcdefghijklmnopqrstuvwxyz01234")).toBe(true);
    expect(needsRehash("$2b$10$abcdefghijklmnopqrstuuabcdefghijklmnopqrstuvwxyz01234")).toBe(true);
    expect(needsRehash("$argon2id$v=19$...")).toBe(true);
  });
});

// ── config validation ─────────────────────────────────────────────────────────
describe("validateConfig", () => {
  const valid: AppConfig = {
    ...config,
    port: 3001,
    gatewayPort: 3002,
    db: { ...config.db, port: 3306 },
    bootstrapAdmin: true,
    bootstrapPassword: "a-long-bootstrap-pass",
    adminOrigin: "https://admin.example.com",
    gatewayOrigin: "https://gw.example.com",
    sessionIdleSeconds: 3600,
    sessionHardMaxSeconds: 86400,
    proxyMaxRequestBytes: 1_048_576,
    proxyMaxResponseBytes: 10_485_760,
    proxyTimeoutMs: 30_000,
    adminMaxRequestBytes: 1_048_576,
    proxyMaxConcurrency: 16,
    proxyBodyTimeoutMs: 15_000,
    sessionTouchIntervalSeconds: 60,
    sessionPurgeIntervalSeconds: 3600
  };

  test("a sane config passes", () => {
    expect(validateConfig(valid)).toEqual([]);
  });

  test.each([
    ["NaN port", { port: Number.NaN }, "PORT"],
    ["negative concurrency", { proxyMaxConcurrency: -1 }, "PROXY_MAX_CONCURRENCY"],
    ["zero concurrency", { proxyMaxConcurrency: 0 }, "PROXY_MAX_CONCURRENCY"],
    ["fractional timeout", { proxyTimeoutMs: 1.5 }, "PROXY_TIMEOUT_MS"],
    ["tiny admin body limit", { adminMaxRequestBytes: 10 }, "ADMIN_MAX_REQUEST_BYTES"],
    ["same ports", { gatewayPort: 3001 }, "must differ"],
    ["tiny body deadline", { proxyBodyTimeoutMs: 10 }, "PROXY_BODY_TIMEOUT_MS"],
    ["touch interval over half the idle time", { sessionIdleSeconds: 100, sessionTouchIntervalSeconds: 51 }, "half of SESSION_IDLE_SECONDS"],
    ["bad gateway origin", { gatewayOrigin: "not a url" }, "GATEWAY_ORIGIN"],
    ["unknown access window zone", { accessWindowTimeZone: "Mars/Olympus_Mons" }, "ACCESS_WINDOW_TZ"],
    ["fixed-offset access window zone", { accessWindowTimeZone: "+02:00" }, "ACCESS_WINDOW_TZ"],
    ["negative token retention", { gatewayTokenRetentionDays: -1 }, "GATEWAY_TOKEN_RETENTION_DAYS"],
    ["NaN token retention", { gatewayTokenRetentionDays: Number.NaN }, "GATEWAY_TOKEN_RETENTION_DAYS"],
    ["fractional token retention", { gatewayTokenRetentionDays: 1.5 }, "GATEWAY_TOKEN_RETENTION_DAYS"],
    ["token retention over 3650", { gatewayTokenRetentionDays: 3651 }, "GATEWAY_TOKEN_RETENTION_DAYS"]
  ] as [string, Partial<AppConfig>, string][])("rejects %s", (_name, change, fragment) => {
    const errors = validateConfig({ ...valid, ...change });
    expect(errors.some((error) => error.includes(fragment))).toBe(true);
  });

  test("GATEWAY_TOKEN_RETENTION_DAYS accepts 0 (never purge) up to 3650", () => {
    expect(validateConfig({ ...valid, gatewayTokenRetentionDays: 0 })).toEqual([]);
    expect(validateConfig({ ...valid, gatewayTokenRetentionDays: 1 })).toEqual([]);
    expect(validateConfig({ ...valid, gatewayTokenRetentionDays: 3650 })).toEqual([]);
  });

  test("strictIntEnv: default when unset, digits only otherwise", () => {
    expect(strictIntEnv(undefined, 180)).toBe(180);
    expect(strictIntEnv("0", 180)).toBe(0);
    expect(strictIntEnv(" 30 ", 180)).toBe(30);
    for (const bad of ["", "0.5", "30d", "1e3", "-1", "abc"]) {
      expect(strictIntEnv(bad, 180)).toBeNaN();
    }
  });

  test("the bootstrap password is not checked when bootstrap is off", () => {
    expect(validateConfig({ ...valid, bootstrapAdmin: false, bootstrapPassword: "" })).toEqual([]);
    expect(configWarnings({ ...valid, bootstrapAdmin: false, bootstrapPassword: "" })).toEqual([]);
  });

  test("a weak bootstrap password is a warning, not a startup error", () => {
    const weak = { ...valid, bootstrapPassword: "short-pass" };
    expect(validateConfig(weak)).toEqual([]);
    expect(configWarnings(weak).join()).toContain("at least 16");
    expect(configWarnings({ ...valid, bootstrapPassword: "p".repeat(73) }).join()).toContain("72 bytes");
    expect(configWarnings(valid)).toEqual([]);
  });

  test("a touch interval of exactly half the idle time is allowed", () => {
    expect(validateConfig({ ...valid, sessionIdleSeconds: 100, sessionTouchIntervalSeconds: 50 })).toEqual([]);
  });

  test("bootstrapPasswordProblem", () => {
    expect(bootstrapPasswordProblem("a-long-bootstrap-pass")).toBeNull();
    expect(bootstrapPasswordProblem("short")).toContain("at least 16");
    expect(bootstrapPasswordProblem("€".repeat(25))).toContain("72 bytes");
  });
});

// ── admin errors ──────────────────────────────────────────────────────────────
describe("admin error handler", () => {
  function appWithBoom() {
    return createAdminApp({ isReady: () => true, adminOrigin: ADMIN_ORIGIN, docsEnabled: false }).get("/boom", () => {
      throw new Error("ER_ACCESS_DENIED_ERROR: secret driver detail at db:3306");
    });
  }

  test("an unexpected error is a 500 with a request id and no raw message", async () => {
    const originalError = console.error;
    const logged: unknown[][] = [];
    console.error = (...args: unknown[]) => {
      logged.push(args);
    };
    try {
      const res = await appWithBoom().handle(new Request("http://admin.localhost/boom"));
      expect(res.status).toBe(500);
      const text = await res.text();
      expect(text).not.toContain("secret");
      expect(text).not.toContain("3306");
      const body = JSON.parse(text);
      expect(body.code).toBe("INTERNAL_ERROR");
      expect(body.requestId).toMatch(/^[0-9a-f-]{36}$/);
      expect(res.headers.get("x-request-id")).toBe(body.requestId);
      expect(res.headers.get("cache-control")).toBe("no-store");
      // The server log keeps the detail, tagged with the same id.
      expect(logged.some((args) => String(args[0]).includes(body.requestId))).toBe(true);
    } finally {
      console.error = originalError;
    }
  });

  test("validation errors keep the 422 shape", async () => {
    const res = await appWithBoom().handle(
      new Request("http://admin.localhost/auth/login", {
        method: "POST",
        headers: { origin: ADMIN_ORIGIN, "x-requested-with": "fetch", "content-type": "application/json" },
        body: JSON.stringify({ username: "u".repeat(129), password: "x" })
      })
    );
    expect(res.status).toBe(422);
    expect((await res.json()).type).toBe("validation");
  });

  test("unknown routes keep the 404", async () => {
    const res = await appWithBoom().handle(new Request("http://admin.localhost/no-such-route"));
    expect(res.status).toBe(404);
  });

  test("an unauthenticated logout is not refused by the session middleware", async () => {
    const res = await appWithBoom().handle(
      new Request("http://admin.localhost/auth/logout", {
        method: "POST",
        headers: { origin: ADMIN_ORIGIN, "x-requested-with": "fetch" }
      })
    );
    expect(res.status).toBe(200);
  });

  test("authenticated JSON is never cached", async () => {
    const res = await appWithBoom().handle(new Request("http://admin.localhost/healthz"));
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
});

describe("protected route gate", () => {
  const user = { id: 1, role: "global_admin", organizationId: 1 };
  const authError = { code: "AUTH_REQUIRED", message: "Authorization required" };

  test("no user: the derived status (401, or 403 for an archived account)", () => {
    const set401 = { headers: {} as Record<string, string | number>, status: undefined as number | string | undefined };
    expect(protectedRouteGate({ authUser: null, _authError: authError, set: set401 })).toEqual(authError);
    expect(set401.status).toBe(401);
    const set403 = { headers: {} as Record<string, string | number>, status: undefined as number | string | undefined };
    protectedRouteGate({ authUser: null, _authError: { code: "ORG_ARCHIVED", message: "x" }, _authStatus: 403, set: set403 });
    expect(set403.status).toBe(403);
  });

  test("a user who must change the password gets 403 PASSWORD_CHANGE_REQUIRED", () => {
    const set = { headers: {} as Record<string, string | number>, status: undefined as number | string | undefined };
    const result = protectedRouteGate({ authUser: { ...user, mustChangePassword: true }, _authError: authError, set });
    expect(set.status).toBe(403);
    expect(result?.code).toBe("PASSWORD_CHANGE_REQUIRED");
  });

  test("a normal user passes", () => {
    const set = { headers: {} as Record<string, string | number> };
    expect(protectedRouteGate({ authUser: { ...user, mustChangePassword: false }, _authError: authError, set })).toBeUndefined();
  });
});

// ── request size limits ──────────────────────────────────────────────────────
describe("listener body limits", () => {
  test("options follow config", () => {
    expect(adminServeOptions({ adminMaxRequestBytes: 1_048_576 })).toEqual({ maxRequestBodySize: 1_048_576 });
    expect(gatewayServeOptions({ proxyMaxRequestBytes: 1_000_000 }).maxRequestBodySize).toBe(1_000_000 + 64 * 1024);
  });

  test("Bun refuses a body over the admin limit with 413", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      ...adminServeOptions({ adminMaxRequestBytes: 2048 }),
      fetch: async (req) => new Response(String((await req.text()).length))
    });
    try {
      const small = await fetch(`http://127.0.0.1:${server.port}/`, { method: "POST", body: "x".repeat(1000) });
      expect(small.status).toBe(200);
      const big = await fetch(`http://127.0.0.1:${server.port}/`, { method: "POST", body: "x".repeat(10_000) });
      expect(big.status).toBe(413);
    } finally {
      server.stop(true);
    }
  });
});

// ── client address and log truncation ────────────────────────────────────────
describe("client address", () => {
  test("trusts only the last forwarded hop, and only from loopback", () => {
    expect(clientIpFrom("127.0.0.1", "6.6.6.6, 203.0.113.9")).toBe("203.0.113.9");
    expect(clientIpFrom("::1", ["6.6.6.6", "198.51.100.2"])).toBe("198.51.100.2");
    expect(clientIpFrom("198.51.100.2", "6.6.6.6")).toBe("198.51.100.2");
    expect(clientIpFrom("::ffff:203.0.113.4", undefined)).toBe("203.0.113.4");
    expect(clientIpFrom(undefined, "6.6.6.6")).toBe("unknown");
  });
});

describe("truncation", () => {
  test("cuts by characters without splitting a surrogate pair", () => {
    expect(truncateChars("abc", 5)).toBe("abc");
    expect(truncateChars("abcdef", 3)).toBe("abc");
    expect(truncateChars("ab😀😀", 3)).toBe("ab😀");
  });

  test("access log text fits its columns", () => {
    const fitted = fitAccessLogText({ method: "PROPPATCHXYZ", path: `/${"p".repeat(2000)}`, clientIp: "x".repeat(100) });
    expect(fitted.path.length).toBe(ACCESS_LOG_PATH_MAX);
    expect(fitted.method.length).toBe(10);
    expect(fitted.clientIp.length).toBe(64);
  });
});

// ── sessions ─────────────────────────────────────────────────────────────────
describe("session helpers", () => {
  const base: SessionUser = {
    session_id: 1,
    user_id: 1,
    username: "ada",
    organization_id: 2,
    role: "user",
    status: "active",
    organization_status: "active",
    must_change_password: 0,
    last_activity_utc: "2026-12-06 10:00:00",
    expires_at_utc: "2026-12-07 10:00:00",
    revoked_at_utc: null
  };

  test("an archived user or organization blocks the session", () => {
    expect(sessionAccountBlock(base)).toBeNull();
    expect(sessionAccountBlock({ ...base, status: "archived" })?.code).toBe("USER_ARCHIVED");
    expect(sessionAccountBlock({ ...base, organization_status: "archived" })?.code).toBe("ORG_ARCHIVED");
  });

  test("activity is written at most once per interval", () => {
    const at = (time: string) => DateTime.fromSQL(`2026-12-06 ${time}`, { zone: "utc" }) as DateTime<true>;
    expect(shouldTouchSession(base, 60, at("10:00:30"))).toBe(false);
    expect(shouldTouchSession(base, 60, at("10:01:00"))).toBe(true);
    expect(shouldTouchSession(base, 0, at("10:00:01"))).toBe(true);
  });
});

// ── bootstrap ────────────────────────────────────────────────────────────────
describe("bootstrap admin", () => {
  type Fake = {
    activeAdmin: boolean;
    usernameTaken: boolean;
    writes: string[];
    audits: string[];
    auditMeta?: Record<string, unknown>[];
  };

  function fakeDeps(state: Fake): BootstrapDeps {
    return {
      query: (async (sqlText: string) => {
        if (sqlText.includes("r.name = 'global_admin' AND us.name = 'active'")) {
          return state.activeAdmin ? [{ id: 9 }] : [];
        }
        if (sqlText.startsWith("SELECT id FROM users WHERE username = ?")) {
          return state.usernameTaken || state.writes.length > 0 ? [{ id: 7 }] : [];
        }
        if (sqlText.startsWith("SELECT id FROM roles") || sqlText.startsWith("SELECT id FROM user_statuses")) {
          return [{ id: 1 }];
        }
        if (sqlText.startsWith("INSERT INTO users")) {
          state.writes.push(sqlText);
          return { affectedRows: 1 };
        }
        throw new Error(`unexpected SQL in bootstrap: ${sqlText}`);
      }) as BootstrapDeps["query"],
      hashPassword: async () => "$2b$12$hash",
      audit: async (entry) => {
        state.audits.push(entry.actionCode);
        state.auditMeta?.push(entry.metadata ?? {});
      }
    };
  }

  const run = (state: Fake) =>
    ensureBootstrapAdmin(1, { enabled: true, password: "a-long-bootstrap-pass", deps: fakeDeps(state) });

  test("does nothing when an active global admin exists", async () => {
    const state: Fake = { activeAdmin: true, usernameTaken: true, writes: [], audits: [] };
    expect(await run(state)).toBe("admin_exists");
    expect(state.writes).toEqual([]);
  });

  test("never re-activates or re-promotes an existing global-admin account", async () => {
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      const state: Fake = { activeAdmin: false, usernameTaken: true, writes: [], audits: [] };
      expect(await run(state)).toBe("username_taken");
      expect(state.writes).toEqual([]);
    } finally {
      console.warn = originalWarn;
    }
  });

  test("creates the account with must_change_password set, and audits it", async () => {
    const originalLog = console.log;
    console.log = () => {};
    try {
      const state: Fake = { activeAdmin: false, usernameTaken: false, writes: [], audits: [], auditMeta: [] };
      expect(await run(state)).toBe("created");
      expect(state.writes).toHaveLength(1);
      expect(state.writes[0]).toContain("must_change_password");
      expect(state.audits).toEqual(["BOOTSTRAP_ADMIN_CREATE"]);
      expect(state.auditMeta).toEqual([{ username: "global-admin", forcedChange: true }]);
    } finally {
      console.log = originalLog;
    }
  });

  test("a short bootstrap password stops creation, and only creation", async () => {
    const short = (state: Fake) =>
      ensureBootstrapAdmin(1, { enabled: true, password: "short-pass", deps: fakeDeps(state) });
    const exists: Fake = { activeAdmin: true, usernameTaken: true, writes: [], audits: [] };
    expect(await short(exists)).toBe("admin_exists");
    const fresh: Fake = { activeAdmin: false, usernameTaken: false, writes: [], audits: [] };
    await expect(short(fresh)).rejects.toThrow("at least 16");
    expect(fresh.writes).toEqual([]);
  });

  test("disabled bootstrap touches nothing", async () => {
    const state: Fake = { activeAdmin: false, usernameTaken: false, writes: [], audits: [] };
    expect(await ensureBootstrapAdmin(1, { enabled: false, deps: fakeDeps(state) })).toBe("disabled");
    expect(state.writes).toEqual([]);
    expect(BOOTSTRAP_USERNAME).toBe("global-admin");
  });
});

// ── database session time zone ───────────────────────────────────────────────
describe("connection time zone", () => {
  test("every new pooled connection is set to UTC", () => {
    const sent: string[] = [];
    applySessionTimeZone({
      query: (sqlText: string, callback?: (error: Error | null) => void) => {
        sent.push(sqlText);
        callback?.(null);
      }
    });
    expect(sent).toEqual([SESSION_TIME_ZONE_SQL]);
    expect(SESSION_TIME_ZONE_SQL).toBe("SET time_zone = '+00:00'");
  });
});
