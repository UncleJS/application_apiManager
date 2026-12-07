// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
/**
 * Login, password change, must-change gating, archived organizations and
 * logout, through the real admin app against an in-memory fake database.
 * The fake answers only the SQL these flows send and throws on anything else.
 */
import { beforeEach, describe, expect, mock, test } from "bun:test";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import type { SQL } from "drizzle-orm";
import { hashToken, SESSION_COOKIE } from "../sessions";

const ADMIN_ORIGIN = "https://admin.localhost:1100";
// The current UTC time, so the session idle timeout never expires the fake sessions.
const TS = new Date().toISOString().slice(0, 19).replace("T", " ");

type FakeUser = {
  id: number;
  username: string;
  password_hash: string;
  organization_id: number;
  role: string;
  status: string;
  must_change_password: number;
};
type FakeSession = { id: number; token_hash: string; user_id: number; revoked: boolean; revoked_utc?: string };

const ORG_STATUS: Record<number, string> = { 1: "active", 2: "active", 3: "archived" };

const PASSWORDS = {
  admin: "bootstrap-pass-1234",
  ada: "ada-password-1234",
  zed: "zed-password-1234"
};
// Low cost keeps the suite fast; verify reads the cost from the hash.
const HASHES = {
  admin: await Bun.password.hash(PASSWORDS.admin, { algorithm: "bcrypt", cost: 4 }),
  ada: await Bun.password.hash(PASSWORDS.ada, { algorithm: "bcrypt", cost: 4 }),
  zed: await Bun.password.hash(PASSWORDS.zed, { algorithm: "bcrypt", cost: 4 })
};

type State = { users: FakeUser[]; sessions: FakeSession[]; audits: string[]; auditMeta: Record<string, unknown>[]; auditChanges: { action: string; targetId: unknown; changes: unknown }[]; rehashes: number; nextSession: number; openGatewayTokens: Record<number, number>; tx: string[]; txSql: string[]; failSql: string | null; deadlockSql: string | null; onBegin: (() => void) | null };
let state: State;

function resetState() {
  state = {
    users: [
      { id: 1, username: "global-admin", password_hash: HASHES.admin, organization_id: 1, role: "global_admin", status: "active", must_change_password: 1 },
      { id: 2, username: "ada", password_hash: HASHES.ada, organization_id: 2, role: "user", status: "active", must_change_password: 0 },
      { id: 3, username: "zed", password_hash: HASHES.zed, organization_id: 3, role: "user", status: "active", must_change_password: 0 }
    ],
    sessions: [],
    audits: [],
    auditMeta: [],
    auditChanges: [],
    rehashes: 0,
    nextSession: 100,
    openGatewayTokens: { 2: 2 },
    tx: [],
    txSql: [],
    failSql: null,
    deadlockSql: null,
    onBegin: null
  };
}
resetState();

const userById = (id: unknown) => state.users.find((u) => u.id === Number(id));
let lastAuditAction = "";

function run(rawSql: string, params: unknown[]): unknown {
  const s = rawSql.replace(/\s+/g, " ").trim();
  if (state.failSql !== null && s === state.failSql) throw new Error("fake db: injected failure");
  if (state.deadlockSql !== null && s === state.deadlockSql) {
    state.deadlockSql = null;
    throw Object.assign(new Error("Deadlock found when trying to get lock"), { code: "ER_LOCK_DEADLOCK", errno: 1213 });
  }
  if (s === "SELECT id FROM sessions WHERE id = ? AND user_id = ? AND revoked_UTC IS NULL AND expires_UTC > ? LOCK IN SHARE MODE") {
    const sess = state.sessions.find((x) => x.id === Number(params[0]) && x.user_id === Number(params[1]) && !x.revoked);
    return sess ? [{ id: sess.id }] : [];
  }
  if (s === "SELECT password_hash, must_change_password FROM users WHERE id = ? FOR UPDATE") {
    const u = userById(params[0]);
    return u ? [{ password_hash: u.password_hash, must_change_password: u.must_change_password }] : [];
  }
  if (s === "SELECT revoked_UTC AS revoked_utc FROM sessions WHERE id = ? FOR UPDATE") {
    const sess = state.sessions.find((x) => x.id === Number(params[0]));
    return sess ? [{ revoked_utc: sess.revoked ? sess.revoked_utc ?? TS : null }] : [];
  }
  if (s === "SELECT organization_id, status_id, password_hash FROM users WHERE id = ? FOR UPDATE") {
    const u = userById(params[0]);
    return u ? [{ organization_id: u.organization_id, status_id: 1, password_hash: u.password_hash }] : [];
  }

  if (s.startsWith("SELECT u.id, u.username, u.password_hash, u.organization_id, r.name as role, s.name as status, os.name as organization_status FROM users u")) {
    // Like MariaDB's default collation: case and accent insensitive.
    const fold = (value: unknown) => String(value).normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
    const u = state.users.find((x) => fold(x.username) === fold(params[0]));
    return u ? [{ ...u, organization_status: ORG_STATUS[u.organization_id] }] : [];
  }
  if (s.startsWith("INSERT INTO sessions ")) {
    const id = state.nextSession++;
    state.sessions.push({ id, token_hash: String(params[0]), user_id: Number(params[1]), revoked: false });
    return { affectedRows: 1, insertId: id };
  }
  if (s.startsWith("SELECT s.id as session_id, s.user_id, s.last_activity_UTC AS last_activity_utc")) {
    const sess = state.sessions.find((x) => x.token_hash === params[0]);
    const u = sess && userById(sess.user_id);
    if (!sess || !u) return [];
    return [{
      session_id: sess.id, user_id: u.id, last_activity_utc: TS, expires_at_utc: "2099-01-01 00:00:00",
      revoked_at_utc: sess.revoked ? TS : null, username: u.username, organization_id: u.organization_id,
      must_change_password: u.must_change_password, role: u.role, status: u.status,
      organization_status: ORG_STATUS[u.organization_id]
    }];
  }
  if (s === "UPDATE sessions SET last_activity_UTC = ? WHERE id = ?") {
    return { affectedRows: 1 };
  }
  if (s === "UPDATE sessions SET revoked_UTC = ? WHERE session_token_hash = ?") {
    for (const sess of state.sessions) if (sess.token_hash === params[1]) sess.revoked = true;
    return { affectedRows: 1 };
  }
  if (s === "UPDATE sessions SET revoked_UTC = ? WHERE id = ?") {
    for (const sess of state.sessions) if (sess.id === Number(params[1])) { sess.revoked = true; sess.revoked_utc = String(params[0]); }
    return { affectedRows: 1 };
  }
  if (s === "UPDATE sessions SET revoked_UTC = ? WHERE user_id = ? AND id <> ? AND revoked_UTC IS NULL") {
    for (const sess of state.sessions) if (sess.user_id === Number(params[1]) && sess.id !== Number(params[2])) sess.revoked = true;
    return { affectedRows: 1 };
  }
  if (s === "SELECT password_hash FROM users WHERE id = ?") {
    const u = userById(params[0]);
    return u ? [{ password_hash: u.password_hash }] : [];
  }
  if (s === "UPDATE users SET password_hash = ?, must_change_password = 0, updated_UTC = ? WHERE id = ?") {
    const u = userById(params[2])!;
    u.password_hash = String(params[0]);
    u.must_change_password = 0;
    return { affectedRows: 1 };
  }
  if (s === "UPDATE users SET password_hash = ?, updated_UTC = ? WHERE id = ? AND password_hash = ?") {
    state.rehashes += 1;
    const u = userById(params[2]);
    if (!u || u.password_hash !== String(params[3])) {
      return { affectedRows: 0 };
    }
    u.password_hash = String(params[0]);
    return { affectedRows: 1 };
  }
  if (s === "UPDATE gateway_tokens SET revoked_UTC = ?, revoked_by_user_id = ? WHERE user_id = ? AND revoked_UTC IS NULL") {
    const userId = Number(params[2]);
    const n = state.openGatewayTokens[userId] ?? 0;
    state.openGatewayTokens[userId] = 0;
    return { affectedRows: n };
  }
  if (s === "SELECT id FROM audit_actions WHERE code = ?") {
    state.audits.push(String(params[0]));
    lastAuditAction = String(params[0]);
    return [{ id: 1 }];
  }
  if (s === "SELECT id FROM audit_entities WHERE name = ?") {
    return [{ id: 1 }];
  }
  if (s.startsWith("INSERT INTO audit_logs ")) {
    // (organization_id, user_id, action_id, entity_id, target_id, metadata_json, changes_json, created_UTC)
    state.auditMeta.push(JSON.parse(String(params[5] ?? "{}")) ?? {});
    state.auditChanges.push({ action: lastAuditAction, targetId: params[4], changes: params[6] === null ? null : JSON.parse(String(params[6])) });
    return { affectedRows: 1 };
  }
  throw new Error(`fake db: unexpected SQL: ${s}`);
}

const dialect = new MySqlDialect();
const execute = async (sqlText: string, params: unknown[] = []) => [run(sqlText, params), []];
const fakePool = {
  execute,
  query: execute,
  getConnection: async () => {
    // A transaction snapshots the state it may change and restores it on rollback.
    let snapshot: string | null = null;
    return {
      execute: async (sqlText: string, params: unknown[] = []) => {
        if (snapshot !== null) state.txSql.push(sqlText.replace(/\s+/g, " ").trim());
        return execute(sqlText, params);
      },
      beginTransaction: async () => {
        state.tx.push("begin");
        // Another transaction that commits just before this one gets the lock.
        state.onBegin?.();
        state.onBegin = null;
        snapshot = JSON.stringify({ users: state.users, sessions: state.sessions, openGatewayTokens: state.openGatewayTokens });
      },
      commit: async () => { state.tx.push("commit"); snapshot = null; },
      rollback: async () => {
        state.tx.push("rollback");
        if (snapshot !== null) Object.assign(state, JSON.parse(snapshot));
        snapshot = null;
      },
      release: () => { state.tx.push("release"); },
      destroy: () => {}
    };
  }
};
const fakeDb = {
  execute: async (q: SQL) => {
    const { sql: text, params } = dialect.sqlToQuery(q);
    return [run(text, params), []];
  }
};
mock.module("../db/client", () => ({ db: fakeDb, pool: fakePool }));

const { createAdminApp } = await import("../app");
const { loginLimiter } = await import("../utils/loginLimit");
const { PASSWORD_CHANGE_MAX_FAILURES, resetPasswordChangeFailures } = await import("./auth");

const app = createAdminApp({ isReady: () => true, adminOrigin: ADMIN_ORIGIN, docsEnabled: false });

async function call(method: string, path: string, options: { body?: unknown; token?: string; xff?: string } = {}) {
  const headers: Record<string, string> = { origin: ADMIN_ORIGIN, "x-requested-with": "fetch" };
  if (options.body !== undefined) headers["content-type"] = "application/json";
  if (options.token) headers.cookie = `${SESSION_COOKIE}=${options.token}`;
  const res = await app.handle(
    new Request(`http://admin.localhost${path}`, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body)
    })
  );
  const text = await res.text();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test helper reads arbitrary JSON shapes
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json, headers: res.headers };
}

async function login(username: string, password: string) {
  const res = await call("POST", "/auth/login", { body: { username, password } });
  const cookie = res.headers.get("set-cookie") ?? "";
  const token = new RegExp(`${SESSION_COOKIE}=([^;]+)`).exec(cookie)?.[1];
  return { ...res, token };
}

beforeEach(() => {
  resetState();
  loginLimiter.reset();
  resetPasswordChangeFailures();
});

describe("login", () => {
  test("a valid login sets a session cookie and is audited", async () => {
    const res = await login("ada", PASSWORDS.ada);
    expect(res.status).toBe(200);
    expect(res.token).toBeTruthy();
    expect(state.sessions).toHaveLength(1);
    expect(state.sessions[0].token_hash).toBe(hashToken(res.token!));
    expect(state.audits).toContain("LOGIN_SUCCESS");
  });

  test("a wrong password and an unknown user get the same 401", async () => {
    const wrong = await login("ada", "not-the-password");
    const unknown = await login(`nobody-${Math.random()}`, "whatever-password");
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body).toEqual(unknown.body);
    expect(state.audits.filter((code) => code === "LOGIN_FAILURE")).toHaveLength(2);
  });

  test("a user of an archived organization cannot log in, even with the right password", async () => {
    const res = await login("zed", PASSWORDS.zed);
    expect(res.status).toBe(401);
    expect(res.body.code).toBe("INVALID_CREDENTIALS");
    expect(state.sessions).toHaveLength(0);
  });

  test("a wrong password over 72 bytes is still a plain 401", async () => {
    const res = await login("ada", "€".repeat(25));
    expect(res.status).toBe(401);
  });

  test("a username over 128 characters fails validation", async () => {
    const res = await login("u".repeat(129), "x");
    expect(res.status).toBe(422);
  });

  test("repeated failures lock the pair with 429 and Retry-After, and the lock is audited", async () => {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect((await login("ada", `bad-${attempt}`)).status).toBe(401);
    }
    const locked = await login("ada", PASSWORDS.ada);
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(state.audits).toContain("LOGIN_RATE_LIMITED");
  });

  test("case and accent variants of a username share the stored name's limit", async () => {
    const variants = ["ada", "ADA", "Ada", "ádá", "àda", "adÄ", "aDa", "áda", "adá", "ÁDA"];
    for (const [attempt, name] of variants.entries()) {
      expect((await login(name, `bad-${attempt}`)).status).toBe(401);
    }
    expect((await login("ãda", PASSWORDS.ada)).status).toBe(429);
    expect((await login("ada", PASSWORDS.ada)).status).toBe(429);
  });
});

describe("archived organization sessions", () => {
  test("an existing session of a user whose org is now archived is refused with 403", async () => {
    const res = await login("ada", PASSWORDS.ada);
    ORG_STATUS[2] = "archived";
    try {
      const me = await call("GET", "/auth/me", { token: res.token });
      expect(me.status).toBe(403);
      expect(me.body.code).toBe("ORG_ARCHIVED");
    } finally {
      ORG_STATUS[2] = "active";
    }
  });
});

describe("must change password", () => {
  test("the bootstrap account is held at /auth/me and /auth/password until it changes the password", async () => {
    const res = await login("global-admin", PASSWORDS.admin);
    expect(res.status).toBe(200);

    const me = await call("GET", "/auth/me", { token: res.token });
    expect(me.status).toBe(200);
    expect(me.body.user.mustChangePassword).toBe(true);
    expect(me.body.accessWindowTimeZone).toBe("Africa/Johannesburg");

    const blocked = await call("GET", "/orgs", { token: res.token });
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe("PASSWORD_CHANGE_REQUIRED");

    const changed = await call("POST", "/auth/password", {
      token: res.token,
      body: { currentPassword: PASSWORDS.admin, newPassword: "a-brand-new-password" }
    });
    expect(changed.status).toBe(200);
    expect(state.users[0].must_change_password).toBe(0);
    expect(state.audits).toContain("PASSWORD_CHANGE");

    const after = await call("GET", "/auth/me", { token: res.token });
    expect(after.body.user.mustChangePassword).toBe(false);
    expect((await login("global-admin", "a-brand-new-password")).status).toBe(200);
  });
});

describe("password change", () => {
  test("revokes the user's other sessions and keeps the caller's", async () => {
    const first = await login("ada", PASSWORDS.ada);
    const second = await login("ada", PASSWORDS.ada);
    const res = await call("POST", "/auth/password", {
      token: second.token,
      body: { currentPassword: PASSWORDS.ada, newPassword: "ada-new-password-99" }
    });
    expect(res.status).toBe(200);
    expect((await call("GET", "/auth/me", { token: first.token })).status).toBe(401);
    expect((await call("GET", "/auth/me", { token: second.token })).status).toBe(200);
  });

  test("keeps the user's gateway API tokens unless asked to revoke them", async () => {
    const session = await login("ada", PASSWORDS.ada);
    const res = await call("POST", "/auth/password", {
      token: session.token,
      body: { currentPassword: PASSWORDS.ada, newPassword: "ada-new-password-99" }
    });
    expect(res.status).toBe(200);
    expect(state.openGatewayTokens[2]).toBe(2);
    expect(state.audits).not.toContain("GATEWAY_TOKEN_REVOKE");
    expect(state.auditMeta.at(-1)).toMatchObject({ revokeApiTokens: false, gatewayTokensRevoked: 0 });
  });

  test("revokeApiTokens: true also revokes the user's gateway API tokens, audited", async () => {
    const session = await login("ada", PASSWORDS.ada);
    const res = await call("POST", "/auth/password", {
      token: session.token,
      body: { currentPassword: PASSWORDS.ada, newPassword: "ada-new-password-99", revokeApiTokens: true }
    });
    expect(res.status).toBe(200);
    expect(state.openGatewayTokens[2]).toBe(0);
    expect(state.openGatewayTokens[3]).toBeUndefined();
    expect(state.audits).toContain("GATEWAY_TOKEN_REVOKE");
    expect(state.auditMeta).toContainEqual(expect.objectContaining({ revokeApiTokens: true, gatewayTokensRevoked: 2 }));
    expect(state.auditMeta).toContainEqual(expect.objectContaining({ ownerUserId: 2, count: 2, reason: "password_change" }));
  });

  test("the PASSWORD_CHANGE audit records the change (hash redacted) and the forced flag, before from the locked row", async () => {
    const session = await login("global-admin", PASSWORDS.admin);
    state.auditChanges = [];
    const res = await call("POST", "/auth/password", {
      token: session.token,
      body: { currentPassword: PASSWORDS.admin, newPassword: "a-brand-new-password" }
    });
    expect(res.status).toBe(200);
    const audit = state.auditChanges.find((a) => a.action === "PASSWORD_CHANGE");
    expect(audit).toEqual({
      action: "PASSWORD_CHANGE",
      targetId: 1,
      changes: {
        password: { before: "[REDACTED]", after: "[REDACTED]" },
        forcedChange: { before: true, after: false }
      }
    });
    expect(JSON.stringify(state.auditChanges)).not.toContain("$2");
  });

  test("an unforced change records only the password, and the bulk token revoke targets the user", async () => {
    const session = await login("ada", PASSWORDS.ada);
    state.auditChanges = [];
    const res = await call("POST", "/auth/password", {
      token: session.token,
      body: { currentPassword: PASSWORDS.ada, newPassword: "ada-new-password-99", revokeApiTokens: true }
    });
    expect(res.status).toBe(200);
    expect(state.auditChanges).toEqual([
      { action: "PASSWORD_CHANGE", targetId: 2, changes: { password: { before: "[REDACTED]", after: "[REDACTED]" } } },
      { action: "GATEWAY_TOKEN_REVOKE", targetId: 2, changes: null }
    ]);
  });

  test("locks the users row, then changes the password and revokes sessions and tokens in one transaction", async () => {
    const session = await login("ada", PASSWORDS.ada);
    state.tx = [];
    state.txSql = [];
    const res = await call("POST", "/auth/password", {
      token: session.token,
      body: { currentPassword: PASSWORDS.ada, newPassword: "ada-new-password-99", revokeApiTokens: true }
    });
    expect(res.status).toBe(200);
    expect(state.tx).toEqual(["begin", "commit", "release"]);
    expect(state.txSql).toEqual([
      "SELECT password_hash, must_change_password FROM users WHERE id = ? FOR UPDATE",
      "SELECT id FROM sessions WHERE id = ? AND user_id = ? AND revoked_UTC IS NULL AND expires_UTC > ? LOCK IN SHARE MODE",
      "UPDATE users SET password_hash = ?, must_change_password = 0, updated_UTC = ? WHERE id = ?",
      "UPDATE sessions SET revoked_UTC = ? WHERE user_id = ? AND id <> ? AND revoked_UTC IS NULL",
      "UPDATE gateway_tokens SET revoked_UTC = ?, revoked_by_user_id = ? WHERE user_id = ? AND revoked_UTC IS NULL"
    ]);
  });

  test("an admin reset that commits while the change is in flight is not undone: 401, nothing written", async () => {
    const session = await login("ada", PASSWORDS.ada);
    state.tx = [];
    state.audits = [];
    const resetHash = await Bun.password.hash("admin-chosen-reset-pw", { algorithm: "bcrypt", cost: 4 });
    // The reset commits after the current password was verified, before the lock.
    state.onBegin = () => {
      state.users[1].password_hash = resetHash;
      for (const s of state.sessions) if (s.user_id === 2) s.revoked = true;
      state.openGatewayTokens[2] = 0;
    };
    const res = await call("POST", "/auth/password", {
      token: session.token,
      body: { currentPassword: PASSWORDS.ada, newPassword: "attacker-password-99" }
    });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe("INVALID_CREDENTIALS");
    expect(state.tx).toEqual(["begin", "rollback", "release"]);
    expect(state.users[1].password_hash).toBe(resetHash);
    expect(state.audits).not.toContain("PASSWORD_CHANGE");
  });

  test("a session revoked while the change is in flight gets 401 and writes nothing", async () => {
    const session = await login("ada", PASSWORDS.ada);
    const before = state.users[1].password_hash;
    const mine = state.sessions[state.sessions.length - 1];
    state.tx = [];
    state.audits = [];
    state.onBegin = () => { mine.revoked = true; };
    const res = await call("POST", "/auth/password", {
      token: session.token,
      body: { currentPassword: PASSWORDS.ada, newPassword: "ada-new-password-99" }
    });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe("SESSION_EXPIRED");
    expect(state.tx).toEqual(["begin", "rollback", "release"]);
    expect(state.users[1].password_hash).toBe(before);
    expect(state.audits).not.toContain("PASSWORD_CHANGE");
  });

  test("a deadlock re-runs the change once: 200, two begins, one rollback, one commit, one audit", async () => {
    const session = await login("ada", PASSWORDS.ada);
    state.tx = [];
    state.audits = [];
    state.deadlockSql = "UPDATE gateway_tokens SET revoked_UTC = ?, revoked_by_user_id = ? WHERE user_id = ? AND revoked_UTC IS NULL";
    const res = await call("POST", "/auth/password", {
      token: session.token,
      body: { currentPassword: PASSWORDS.ada, newPassword: "ada-new-password-99", revokeApiTokens: true }
    });
    expect(res.status).toBe(200);
    expect(state.tx).toEqual(["begin", "rollback", "release", "begin", "commit", "release"]);
    expect(await Bun.password.verify("ada-new-password-99", state.users[1].password_hash)).toBe(true);
    expect(state.openGatewayTokens[2] ?? 0).toBe(0);
    expect(state.audits.filter((a) => a === "PASSWORD_CHANGE")).toHaveLength(1);
  });

  test("a failure inside the change rolls it all back: old password, sessions and tokens kept, 500", async () => {
    const other = await login("ada", PASSWORDS.ada);
    const session = await login("ada", PASSWORDS.ada);
    state.tx = [];
    state.audits = [];
    state.failSql = "UPDATE gateway_tokens SET revoked_UTC = ?, revoked_by_user_id = ? WHERE user_id = ? AND revoked_UTC IS NULL";
    const res = await call("POST", "/auth/password", {
      token: session.token,
      body: { currentPassword: PASSWORDS.ada, newPassword: "ada-new-password-99", revokeApiTokens: true }
    });
    state.failSql = null;
    expect(res.status).toBe(500);
    expect(state.tx).toEqual(["begin", "rollback", "release"]);
    expect(await Bun.password.verify(PASSWORDS.ada, state.users[1].password_hash)).toBe(true);
    expect(state.openGatewayTokens[2]).toBe(2);
    expect((await call("GET", "/auth/me", { token: other.token })).status).toBe(200);
    expect(state.audits).not.toContain("PASSWORD_CHANGE");
  });

  test("a wrong current password is 401", async () => {
    const session = await login("ada", PASSWORDS.ada);
    const res = await call("POST", "/auth/password", {
      token: session.token,
      body: { currentPassword: "wrong-current", newPassword: "ada-new-password-99" }
    });
    expect(res.status).toBe(401);
    expect(await Bun.password.verify(PASSWORDS.ada, state.users[1].password_hash)).toBe(true);
  });

  test("a short new password fails validation, a long one is 400, an unchanged one is 400", async () => {
    const session = await login("ada", PASSWORDS.ada);
    const short = await call("POST", "/auth/password", { token: session.token, body: { currentPassword: PASSWORDS.ada, newPassword: "short" } });
    expect(short.status).toBe(422);
    const long = await call("POST", "/auth/password", { token: session.token, body: { currentPassword: PASSWORDS.ada, newPassword: "€".repeat(25) } });
    expect(long.status).toBe(400);
    expect(long.body.code).toBe("PASSWORD_TOO_LONG");
    const same = await call("POST", "/auth/password", { token: session.token, body: { currentPassword: PASSWORDS.ada, newPassword: PASSWORDS.ada } });
    expect(same.status).toBe(400);
    expect(same.body.code).toBe("PASSWORD_UNCHANGED");
  });

  test("requires a session", async () => {
    const res = await call("POST", "/auth/password", { body: { currentPassword: "x", newPassword: "long-enough-password" } });
    expect(res.status).toBe(401);
  });
});

describe("logout", () => {
  test("revokes the session, clears the cookie and is audited", async () => {
    const session = await login("ada", PASSWORDS.ada);
    const res = await call("POST", "/auth/logout", { token: session.token });
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(state.sessions[0].revoked).toBe(true);
    expect(state.audits).toContain("LOGOUT");
    expect((await call("GET", "/auth/me", { token: session.token })).status).toBe(401);
  });

  test("without a session is still 200", async () => {
    expect((await call("POST", "/auth/logout")).status).toBe(200);
  });
});

// Requests through app.handle have no peer, so their client address is "unknown".
const TEST_CLIENT_IP = "unknown";

function lockAccountFromElsewhere(username: string) {
  for (let index = 0; index < 30; index += 1) {
    loginLimiter.recordFailure(`198.51.100.${index}`, username);
  }
}

describe("account lock and known-good addresses", () => {
  test("an attacker locks the account; the owner from a known-good address still logs in", async () => {
    expect((await login("ada", PASSWORDS.ada)).status).toBe(200);
    lockAccountFromElsewhere("ada");
    expect(loginLimiter.check("192.0.2.77", "ada").limited).toBe(true);
    const again = await login("ada", PASSWORDS.ada);
    expect(again.status).toBe(200);
  });

  test("without a prior login from this address the account lock applies", async () => {
    lockAccountFromElsewhere("ada");
    expect((await login("ada", PASSWORDS.ada)).status).toBe(429);
  });

  test("an account lock does not block a password change from a signed-in session", async () => {
    const session = await login("ada", PASSWORDS.ada);
    // Forget the trusted pair, so only the ip_user-only rule can let it through.
    loginLimiter.reset();
    lockAccountFromElsewhere("ada");
    expect(loginLimiter.check(TEST_CLIENT_IP, "ada").limited).toBe(true);
    const res = await call("POST", "/auth/password", {
      token: session.token,
      body: { currentPassword: PASSWORDS.ada, newPassword: "ada-new-password-99" }
    });
    expect(res.status).toBe(200);
  });

  test("attempts refused while locked write no audit rows", async () => {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await login("ada", `bad-${attempt}`);
    }
    const before = state.audits.length;
    expect((await login("ada", "bad-again")).status).toBe(429);
    expect((await login(`nobody-${Math.random()}`, "x")).status).toBe(401);
    expect(state.audits.length).toBe(before + 1);
  });
});

describe("login failure audit metadata", () => {
  test("stores the username only for a real account", async () => {
    await login("ada", "wrong-password");
    await login("my-secret-typed-in-the-wrong-box", "whatever");
    const failures = state.auditMeta.filter((meta) => "reason" in meta);
    expect(failures[0]).toMatchObject({ username: "ada", reason: "bad_password" });
    expect(failures[1]).toMatchObject({ unknownUser: true, reason: "unknown_user" });
    expect(JSON.stringify(failures[1])).not.toContain("my-secret");
  });
});

describe("passwords longer than 72 bytes from before the limit", () => {
  // Real bcryptjs 2.4.3 hash of LONG (96 UTF-8 bytes). bcryptjs used only the
  // first 72 bytes, which here end in the middle of a "ü".
  const LONG = "Pässwörd-" + "ü".repeat(40) + "-tail";
  const BCRYPTJS_LONG = "$2a$04$yhMpClQ22110ytl.fsOJ7ud/9ubnBswRDja3ytAF1dAmCnWsGh7j6";

  function addLegacyUser() {
    state.users.push({
      id: 9, username: "legacy", password_hash: BCRYPTJS_LONG, organization_id: 2,
      role: "user", status: "active", must_change_password: 0
    });
  }

  test("still log in, and the hash is upgraded to $2b$ cost 12 that keeps working", async () => {
    addLegacyUser();
    expect(Buffer.byteLength(LONG)).toBe(96);
    const first = await login("legacy", LONG);
    expect(first.status).toBe(200);
    const stored = state.users.find((u) => u.id === 9)!.password_hash;
    expect(stored.startsWith("$2b$12$")).toBe(true);
    expect(state.rehashes).toBe(1);
    expect((await login("legacy", LONG)).status).toBe(200);
    expect((await login("legacy", LONG.slice(0, 20))).status).toBe(401);
  });

  test("work as the current password, while a new one must still fit in 72 bytes", async () => {
    addLegacyUser();
    const session = await login("legacy", LONG);
    const tooLong = await call("POST", "/auth/password", {
      token: session.token,
      body: { currentPassword: LONG, newPassword: LONG + "-2" }
    });
    expect(tooLong.body.code).toBe("PASSWORD_TOO_LONG");
    const ok = await call("POST", "/auth/password", {
      token: session.token,
      body: { currentPassword: LONG, newPassword: "a-fresh-short-password" }
    });
    expect(ok.status).toBe(200);
  });

  test("over 1024 characters is a validation error", async () => {
    expect((await login("ada", "x".repeat(1025))).status).toBe(422);
  });
});

describe("bcrypt rehash", () => {
  test("a current $2b$ cost-12 hash is left alone", async () => {
    const hash = await Bun.password.hash(PASSWORDS.ada, { algorithm: "bcrypt", cost: 12 });
    state.users[1].password_hash = hash;
    expect((await login("ada", PASSWORDS.ada)).status).toBe(200);
    expect(state.users[1].password_hash).toBe(hash);
    expect(state.rehashes).toBe(0);
  });
});

describe("wrong current passwords on one session", () => {
  test("the last allowed one revokes the session, is audited, and the session stops working", async () => {
    const session = await login("ada", PASSWORDS.ada);
    const change = (currentPassword: string) =>
      call("POST", "/auth/password", {
        token: session.token,
        body: { currentPassword, newPassword: "ada-new-password-99" }
      });
    for (let attempt = 1; attempt < PASSWORD_CHANGE_MAX_FAILURES; attempt += 1) {
      const res = await change(`wrong-${attempt}`);
      expect(res.status).toBe(401);
      expect(res.body.code).toBe("INVALID_CREDENTIALS");
    }
    const auditsBefore = state.audits.length;
    const last = await change("wrong-last");
    expect(last.status).toBe(401);
    expect(last.body.code).toBe("SESSION_REVOKED");
    expect(last.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(state.sessions.find((s) => s.token_hash === hashToken(session.token!))?.revoked).toBe(true);
    expect(state.audits.slice(auditsBefore)).toContain("SESSION_REVOKE");
    expect(state.auditMeta.at(-1)).toMatchObject({ reason: "password_change_failures" });
    const revoked = state.sessions.find((s) => s.token_hash === hashToken(session.token!))!;
    expect(state.auditChanges.at(-1)).toEqual({
      action: "SESSION_REVOKE",
      targetId: revoked.id,
      changes: { revokedUtc: { before: null, after: `${revoked.revoked_utc!.replace(" ", "T")}.000Z` } }
    });
    // Even the right password no longer helps on this session, and nothing changed.
    expect((await change(PASSWORDS.ada)).status).toBe(401);
    expect(await Bun.password.verify(PASSWORDS.ada, state.users[1].password_hash)).toBe(true);
  });

  test("a correct current password resets the count", async () => {
    const session = await login("ada", PASSWORDS.ada);
    const change = (currentPassword: string, newPassword: string) =>
      call("POST", "/auth/password", { token: session.token, body: { currentPassword, newPassword } });
    for (let attempt = 1; attempt < PASSWORD_CHANGE_MAX_FAILURES; attempt += 1) {
      expect((await change(`wrong-${attempt}`, "ada-new-password-99")).status).toBe(401);
    }
    expect((await change(PASSWORDS.ada, "ada-new-password-99")).status).toBe(200);
    for (let attempt = 1; attempt < PASSWORD_CHANGE_MAX_FAILURES; attempt += 1) {
      expect((await change(`wrong-${attempt}`, "ada-newer-password-99")).body.code).toBe("INVALID_CREDENTIALS");
    }
  });

  test("the count is per session", async () => {
    const first = await login("ada", PASSWORDS.ada);
    const second = await login("ada", PASSWORDS.ada);
    for (let attempt = 1; attempt < PASSWORD_CHANGE_MAX_FAILURES; attempt += 1) {
      await call("POST", "/auth/password", {
        token: first.token,
        body: { currentPassword: `wrong-${attempt}`, newPassword: "ada-new-password-99" }
      });
    }
    const other = await call("POST", "/auth/password", {
      token: second.token,
      body: { currentPassword: "wrong-again", newPassword: "ada-new-password-99" }
    });
    expect(other.body.code).toBe("INVALID_CREDENTIALS");
  });
});

describe("gateway API tokens on the admin API", () => {
  test("are refused from the header and the cookie, even if a session had the same hash", async () => {
    const { generateGatewayToken } = await import("../gatewayTokens");
    const { token } = generateGatewayToken();
    // Worst case: a session row that would match the token. The format check
    // must refuse it before any lookup.
    state.sessions.push({ id: 999, token_hash: hashToken(token), user_id: 2, revoked: false });

    const viaCookie = await call("GET", "/auth/me", { token });
    expect(viaCookie.status).toBe(401);
    expect(viaCookie.body.code).toBe("INVALID_TOKEN");

    const viaHeader = await app.handle(
      new Request("http://admin.localhost/tokens/mine", {
        headers: { origin: ADMIN_ORIGIN, "x-requested-with": "fetch", authorization: `Bearer ${token}` }
      })
    );
    expect(viaHeader.status).toBe(401);
    expect((await viaHeader.json()).code).toBe("INVALID_TOKEN");
  });
});

describe("audit changes", () => {
  test("login and logout change no data: their audit rows carry no changes", async () => {
    const session = await login("ada", PASSWORDS.ada);
    await login("ada", "wrong-password-123");
    expect((await call("POST", "/auth/logout", { token: session.token })).status).toBe(200);
    const rows = state.auditChanges.filter((a) => ["LOGIN_SUCCESS", "LOGIN_FAILURE", "LOGOUT"].includes(a.action));
    expect(rows.map((a) => a.action).sort()).toEqual(["LOGIN_FAILURE", "LOGIN_SUCCESS", "LOGOUT"]);
    expect(rows.every((a) => a.changes === null)).toBe(true);
  });
});
