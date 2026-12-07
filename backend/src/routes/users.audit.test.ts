// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
/**
 * Before/after values in the audit rows of user and session writes, and of the
 * bootstrap admin create. The real route plugins run against an in-memory fake
 * of the database that answers only the SQL these routes send. "Before" values
 * must come from the row as locked inside the transaction, so the fake can
 * change a user between the route's pre-checks and the lock (onBegin).
 */
import { beforeEach, describe, expect, mock, test } from "bun:test";
import { Elysia } from "elysia";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import type { SQL } from "drizzle-orm";
import type { AuthUser } from "../middleware/authenticate";
import type { BootstrapDeps } from "../bootstrap";

const ROLES: Record<number, string> = { 1: "global_admin", 2: "org_admin", 3: "user" };
const STATUSES: Record<number, string> = { 1: "active", 2: "archived" };
const ACME = 2;
const GLOBEX = 3;

type FakeUser = {
  id: number;
  username: string;
  organization_id: number;
  role_id: number;
  status_id: number;
  password_hash: string;
  must_change_password: number;
};
type FakeSession = { id: number; user_id: number; revoked_UTC: string | null };
type Audit = { action: string; organizationId: unknown; targetId: unknown; metadata: Record<string, unknown>; changes: unknown };

type State = {
  users: FakeUser[];
  sessions: FakeSession[];
  audits: Audit[];
  txSql: string[];
  /** Runs at the start of the next transaction: a write that committed just before the lock. */
  onBegin: (() => void) | null;
  /** SQL that fails once with a deadlock. */
  deadlockSql: string | null;
};
let state: State;
let lastAction = "";

function resetState() {
  state = {
    users: [
      { id: 1, username: "root", organization_id: 1, role_id: 1, status_id: 1, password_hash: "$2b$12$old-root", must_change_password: 0 },
      { id: 2, username: "acme-admin", organization_id: ACME, role_id: 2, status_id: 1, password_hash: "$2b$12$old-admin", must_change_password: 0 },
      { id: 3, username: "acme-user", organization_id: ACME, role_id: 3, status_id: 1, password_hash: "$2b$12$old-user", must_change_password: 1 }
    ],
    sessions: [
      { id: 30, user_id: 3, revoked_UTC: null },
      { id: 31, user_id: 3, revoked_UTC: "2026-03-04 05:06:07" }
    ],
    audits: [],
    txSql: [],
    onBegin: null,
    deadlockSql: null
  };
}
resetState();

const userById = (id: unknown) => state.users.find((u) => u.id === Number(id));
const idByName = (table: Record<number, string>, name: string) => Number(Object.keys(table).find((k) => table[Number(k)] === name));

function run(rawSql: string, params: unknown[]): unknown {
  const s = rawSql.replace(/\s+/g, " ").trim();
  let m: RegExpExecArray | null;
  if (state.deadlockSql !== null && s === state.deadlockSql) {
    state.deadlockSql = null;
    throw Object.assign(new Error("Deadlock found when trying to get lock"), { code: "ER_LOCK_DEADLOCK", errno: 1213 });
  }
  if (s === "SELECT u.id, u.organization_id, r.name AS role FROM users u JOIN roles r ON u.role_id = r.id WHERE u.id = ?") {
    const u = userById(params[0]);
    return u ? [{ id: u.id, organization_id: u.organization_id, role: ROLES[u.role_id] }] : [];
  }
  if (s === "SELECT u.id, u.organization_id, r.name AS role FROM sessions s JOIN users u ON s.user_id = u.id JOIN roles r ON u.role_id = r.id WHERE s.id = ?") {
    const sess = state.sessions.find((x) => x.id === Number(params[0]));
    const u = sess && userById(sess.user_id);
    return u ? [{ id: u.id, organization_id: u.organization_id, role: ROLES[u.role_id] }] : [];
  }
  if (s === "SELECT username, organization_id, role_id, status_id, password_hash, must_change_password FROM users WHERE id = ? FOR UPDATE") {
    const u = userById(params[0]);
    return u ? [{ ...u }] : [];
  }
  if (s === "SELECT revoked_UTC AS revoked_utc FROM sessions WHERE id = ? FOR UPDATE") {
    const sess = state.sessions.find((x) => x.id === Number(params[0]));
    return sess ? [{ revoked_utc: sess.revoked_UTC }] : [];
  }
  if (s === "SELECT name FROM roles WHERE id = ?") {
    const name = ROLES[Number(params[0])];
    return name ? [{ name }] : [];
  }
  if (s === "SELECT name FROM user_statuses WHERE id = ?") {
    const name = STATUSES[Number(params[0])];
    return name ? [{ name }] : [];
  }
  if ((m = /^SELECT id FROM user_statuses WHERE name = '(\w+)'$/.exec(s))) {
    return [{ id: idByName(STATUSES, m[1]) }];
  }
  if (s.startsWith("INSERT INTO users ")) {
    const [username, password_hash, organization_id, role_id, status_id] = params;
    if (state.users.some((u) => u.username === username)) throw Object.assign(new Error("dup"), { code: "ER_DUP_ENTRY" });
    const id = 100 + state.users.length;
    state.users.push({
      id, username: String(username), password_hash: String(password_hash), organization_id: Number(organization_id),
      role_id: Number(role_id), status_id: Number(status_id), must_change_password: 0
    });
    return { affectedRows: 1, insertId: id };
  }
  if (s === "SELECT id FROM users WHERE username = ?") {
    const u = state.users.find((x) => x.username === params[0]);
    return u ? [{ id: u.id }] : [];
  }
  if ((m = /^UPDATE users SET (.+) WHERE id = \?$/.exec(s))) {
    const u = userById(params[params.length - 1])!;
    const columns = m[1].split(", ").map((part) => part.replace(" = ?", ""));
    columns.forEach((column, i) => {
      if (column !== "updated_UTC") (u as Record<string, unknown>)[column] = params[i];
    });
    return { affectedRows: 1 };
  }
  if (s === "UPDATE sessions SET revoked_UTC = ? WHERE user_id = ? AND revoked_UTC IS NULL") {
    for (const sess of state.sessions) if (sess.user_id === Number(params[1]) && sess.revoked_UTC === null) sess.revoked_UTC = String(params[0]);
    return { affectedRows: 1 };
  }
  if (s === "UPDATE sessions SET revoked_UTC = ? WHERE id = ?") {
    for (const sess of state.sessions) if (sess.id === Number(params[1])) sess.revoked_UTC = String(params[0]);
    return { affectedRows: 1 };
  }
  if (s === "UPDATE gateway_tokens SET revoked_UTC = ?, revoked_by_user_id = ? WHERE user_id = ? AND revoked_UTC IS NULL") {
    return { affectedRows: 2 };
  }
  if (s === "SELECT id FROM audit_actions WHERE code = ?") {
    lastAction = String(params[0]);
    return [{ id: 1 }];
  }
  if (s === "SELECT id FROM audit_entities WHERE name = ?") return [{ id: 1 }];
  if (s.startsWith("INSERT INTO audit_logs ")) {
    // (organization_id, user_id, action_id, entity_id, target_id, metadata_json, changes_json, created_UTC)
    state.audits.push({
      action: lastAction,
      organizationId: params[0],
      targetId: params[4],
      metadata: JSON.parse(String(params[5])),
      changes: params[6] === null ? null : JSON.parse(String(params[6]))
    });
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
    let snapshot: string | null = null;
    return {
      execute: async (sqlText: string, params: unknown[] = []) => {
        if (snapshot !== null) state.txSql.push(sqlText.replace(/\s+/g, " ").trim());
        if (snapshot !== null && /INSERT INTO audit_logs/.test(sqlText)) throw new Error("audit written inside a transaction");
        return execute(sqlText, params);
      },
      beginTransaction: async () => {
        state.onBegin?.();
        state.onBegin = null;
        snapshot = JSON.stringify({ users: state.users, sessions: state.sessions });
      },
      commit: async () => { snapshot = null; },
      rollback: async () => {
        if (snapshot !== null) Object.assign(state, JSON.parse(snapshot));
        snapshot = null;
      },
      release: () => {},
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

const { usersPlugin } = await import("./users");
const { sessionsPlugin } = await import("./sessions");
const { ensureBootstrapAdmin } = await import("../bootstrap");

let caller: AuthUser | null = null;
const app = new Elysia()
  .derive({ as: "global" }, () => ({
    authUser: caller,
    _authError: { code: "AUTH_REQUIRED", message: "Authorization required", details: {} }
  }))
  .use(usersPlugin)
  .use(sessionsPlugin);

function as(id: number) {
  const u = userById(id)!;
  caller = { id: u.id, role: ROLES[u.role_id], organizationId: u.organization_id };
}

async function call(method: string, path: string, body?: unknown) {
  const res = await app.handle(
    new Request(`http://test${path}`, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
  );
  const text = await res.text();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test helper reads arbitrary JSON shapes
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json };
}

const audit = (action: string) => state.audits.filter((a) => a.action === action);
const REDACTED = { before: "[REDACTED]", after: "[REDACTED]" };

beforeEach(() => {
  resetState();
  as(1);
});

describe("USER_CREATE", () => {
  test("before null, after the created fields, password redacted, target the new id", async () => {
    const res = await call("POST", "/users", { username: "new-user", password: "a-long-enough-password", organizationId: ACME, roleId: 3 });
    expect(res.status).toBe(201);
    expect(audit("USER_CREATE")).toEqual([{
      action: "USER_CREATE",
      organizationId: ACME,
      targetId: res.body.id,
      metadata: { username: "new-user" },
      changes: {
        username: { before: null, after: "new-user" },
        organizationId: { before: null, after: ACME },
        role: { before: null, after: "user" },
        status: { before: null, after: "active" },
        forcedChange: { before: null, after: false },
        password: { before: null, after: "[REDACTED]" }
      }
    }]);
  });
});

describe("USER_UPDATE", () => {
  test("every field the request changed, with the locked row's values as before", async () => {
    const res = await call("PUT", "/users/3", { username: "acme-renamed", password: "a-new-long-password", organizationId: GLOBEX, roleId: 2, statusId: 2 });
    expect(res.status).toBe(200);
    // A move to another org: one row per org, each with only its own side.
    const [source, destination] = audit("USER_UPDATE");
    expect(source.organizationId).toBe(ACME);
    expect(destination.organizationId).toBe(GLOBEX);
    expect(source.targetId).toBe(3);
    expect(destination.targetId).toBe(3);
    const hidden = "[REDACTED]";
    expect(source.changes).toEqual({
      username: { before: "acme-user", after: hidden },
      password: REDACTED,
      organizationId: { before: ACME, after: GLOBEX },
      role: { before: "user", after: hidden },
      status: { before: "active", after: hidden }
    });
    expect(destination.changes).toEqual({
      username: { before: hidden, after: "acme-renamed" },
      password: REDACTED,
      organizationId: { before: ACME, after: GLOBEX },
      role: { before: hidden, after: "org_admin" },
      status: { before: hidden, after: "archived" }
    });
    expect(source.metadata).toEqual({ movedToOrganizationId: GLOBEX });
    expect(destination.metadata).toEqual(expect.objectContaining({ movedFromOrganizationId: ACME }));
    expect(JSON.stringify(state.audits)).not.toContain("$2b$");
    // The bulk token revoke row targets the owning user and carries no changes.
    expect(audit("GATEWAY_TOKEN_REVOKE")).toEqual([
      expect.objectContaining({ targetId: 3, changes: null, metadata: expect.objectContaining({ count: 2, ownerUserId: 3 }) })
    ]);
  });

  test("resubmitted unchanged values drop out; only the real change is recorded", async () => {
    const res = await call("PUT", "/users/3", { username: "acme-user-2", roleId: 3, statusId: 1 });
    expect(res.status).toBe(200);
    expect(audit("USER_UPDATE")[0].changes).toEqual({ username: { before: "acme-user", after: "acme-user-2" } });
  });

  test("before is read under the lock: a rename that committed after the pre-checks shows as before", async () => {
    state.onBegin = () => { userById(3)!.username = "renamed-meanwhile"; };
    expect((await call("PUT", "/users/3", { username: "acme-final" })).status).toBe(200);
    expect(audit("USER_UPDATE")[0].changes).toEqual({ username: { before: "renamed-meanwhile", after: "acme-final" } });
    expect(state.txSql[0]).toBe("SELECT username, organization_id, role_id, status_id, password_hash, must_change_password FROM users WHERE id = ? FOR UPDATE");
  });

  test("a deadlock re-runs the transaction; one audit row with the right before", async () => {
    state.deadlockSql = "UPDATE gateway_tokens SET revoked_UTC = ?, revoked_by_user_id = ? WHERE user_id = ? AND revoked_UTC IS NULL";
    expect((await call("PUT", "/users/3", { password: "a-new-long-password" })).status).toBe(200);
    expect(audit("USER_UPDATE")).toHaveLength(1);
    expect(audit("USER_UPDATE")[0].changes).toEqual({ password: REDACTED });
  });
});

describe("USER_ARCHIVE / USER_UNARCHIVE", () => {
  test("archive: status active → archived, target the user", async () => {
    expect((await call("POST", "/users/3/archive")).status).toBe(200);
    expect(audit("USER_ARCHIVE")).toEqual([
      expect.objectContaining({ targetId: 3, organizationId: ACME, changes: { status: { before: "active", after: "archived" } } })
    ]);
    expect(audit("GATEWAY_TOKEN_REVOKE")).toEqual([expect.objectContaining({ targetId: 3, changes: null })]);
  });

  test("unarchive locks the users row first and records archived → active", async () => {
    userById(3)!.status_id = 2;
    expect((await call("POST", "/users/3/unarchive")).status).toBe(200);
    expect(state.txSql).toEqual([
      "SELECT username, organization_id, role_id, status_id, password_hash, must_change_password FROM users WHERE id = ? FOR UPDATE",
      "UPDATE users SET status_id = ?, updated_UTC = ? WHERE id = ?"
    ]);
    expect(userById(3)!.status_id).toBe(1);
    expect(audit("USER_UNARCHIVE")).toEqual([
      expect.objectContaining({ targetId: 3, changes: { status: { before: "archived", after: "active" } } })
    ]);
  });

  test("unarchive of an already active user records no change", async () => {
    expect((await call("POST", "/users/3/unarchive")).status).toBe(200);
    expect(audit("USER_UNARCHIVE")[0].changes).toEqual({});
  });

  test("unarchive of a user moved to another org meanwhile: 409, nothing written or audited", async () => {
    userById(3)!.status_id = 2;
    state.onBegin = () => { userById(3)!.organization_id = GLOBEX; };
    const res = await call("POST", "/users/3/unarchive");
    expect(res.status).toBe(409);
    expect(userById(3)!.status_id).toBe(2);
    expect(state.audits).toEqual([]);
  });
});

describe("SESSION_REVOKE", () => {
  test("revokedUtc null → the revoke time (ISO 8601 Z), target the session", async () => {
    expect((await call("POST", "/sessions/30/revoke")).status).toBe(200);
    const revokedAt = state.sessions.find((x) => x.id === 30)!.revoked_UTC!;
    expect(state.txSql).toEqual([
      "SELECT revoked_UTC AS revoked_utc FROM sessions WHERE id = ? FOR UPDATE",
      "UPDATE sessions SET revoked_UTC = ? WHERE id = ?"
    ]);
    expect(audit("SESSION_REVOKE")).toEqual([{
      action: "SESSION_REVOKE",
      organizationId: ACME,
      targetId: 30,
      metadata: { sessionId: 30, sessionUserId: 3 },
      changes: { revokedUtc: { before: null, after: `${revokedAt.replace(" ", "T")}.000Z` } }
    }]);
  });

  test("an already revoked session shows its earlier revoke time as before", async () => {
    expect((await call("POST", "/sessions/31/revoke")).status).toBe(200);
    const change = (audit("SESSION_REVOKE")[0].changes as Record<string, { before: unknown }>).revokedUtc;
    expect(change.before).toBe("2026-03-04T05:06:07.000Z");
  });

  test("a session purged between the check and the lock: 404, no audit", async () => {
    state.onBegin = () => { state.sessions = state.sessions.filter((x) => x.id !== 30); };
    expect((await call("POST", "/sessions/30/revoke")).status).toBe(404);
    expect(state.audits).toEqual([]);
  });
});

describe("BOOTSTRAP_ADMIN_CREATE", () => {
  test("before null, after the created account, password redacted", async () => {
    const entries: { entityId: number | null; changes?: unknown }[] = [];
    let created = false;
    const originalLog = console.log;
    console.log = () => {};
    try {
      const outcome = await ensureBootstrapAdmin(1, {
        enabled: true,
        password: "a-long-bootstrap-pass",
        deps: {
          query: (async (sqlText: string) => {
            if (sqlText.includes("r.name = 'global_admin' AND us.name = 'active'")) return [];
            if (sqlText.startsWith("SELECT id FROM users WHERE username = ?")) return created ? [{ id: 7 }] : [];
            if (sqlText.startsWith("SELECT id FROM roles") || sqlText.startsWith("SELECT id FROM user_statuses")) return [{ id: 1 }];
            if (sqlText.startsWith("INSERT INTO users")) { created = true; return { affectedRows: 1 }; }
            throw new Error(`unexpected SQL in bootstrap: ${sqlText}`);
          }) as BootstrapDeps["query"],
          hashPassword: async () => "$2b$12$hash",
          audit: async (entry) => { entries.push(entry); }
        }
      });
      expect(outcome).toBe("created");
    } finally {
      console.log = originalLog;
    }
    expect(entries).toHaveLength(1);
    expect(entries[0].entityId).toBe(7);
    expect(entries[0].changes).toEqual({
      username: { before: null, after: "global-admin" },
      organizationId: { before: null, after: 1 },
      role: { before: null, after: "global_admin" },
      status: { before: null, after: "active" },
      forcedChange: { before: null, after: true },
      password: { before: null, after: "[REDACTED]" }
    });
  });
});
