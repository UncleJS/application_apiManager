// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
/**
 * Audit before/after values of the access window and API permission routes
 * (routes/windows.ts, routes/permissions.ts), against an in-memory fake of the
 * database that answers only the SQL those routes send. Transactions hold
 * their writes until commit, so a test sees what a rollback leaves behind.
 */
import { beforeEach, describe, expect, mock, test } from "bun:test";
import { Elysia } from "elysia";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import type { SQL } from "drizzle-orm";
import type { AuthUser } from "../middleware/authenticate";

type UserRow = { id: number; organization_id: number; role: string };
type WindowRow = {
  id: number;
  subject_type: "user" | "api";
  subject_id: number;
  day_of_week: number;
  start_time: string;
  end_time: string;
  is_active: number;
};
type PermRow = { id: number; user_id: number; api_id: number };

const ACME = 2;
const U = {
  globalAdmin: { id: 1, organization_id: 1, role: "global_admin" },
  acmeAdmin: { id: 2, organization_id: ACME, role: "org_admin" },
  acmeUser: { id: 3, organization_id: ACME, role: "user" }
} satisfies Record<string, UserRow>;
const APIS = [{ id: 1, organization_id: ACME }, { id: 2, organization_id: ACME }];

type State = {
  windows: WindowRow[];
  perms: PermRow[];
  nextId: number;
  audits: unknown[][];
  tx: string[];
  txSql: string[];
  /** The next statement starting with this text fails once with a deadlock. */
  deadlockSql: string | null;
  /** When true, the window row is gone by the time it is locked. */
  windowGoneAtLock: boolean;
};
let state: State;

function resetState() {
  state = {
    windows: [{ id: 20, subject_type: "user", subject_id: U.acmeUser.id, day_of_week: 1, start_time: "08:00:00", end_time: "17:00:00", is_active: 1 }],
    perms: [{ id: 7, user_id: U.acmeUser.id, api_id: 1 }],
    nextId: 100,
    audits: [],
    tx: [],
    txSql: [],
    deadlockSql: null,
    windowGoneAtLock: false
  };
}
resetState();

const userById = (id: unknown) => Object.values(U).find((u) => u.id === Number(id));
const apiById = (id: unknown) => APIS.find((a) => a.id === Number(id));
/** TIME columns come back as HH:mm:ss. */
const asTime = (v: unknown) => (String(v).length === 5 ? `${String(v)}:00` : String(v));

function run(rawSql: string, params: unknown[]): unknown {
  const s = rawSql.replace(/\s+/g, " ").trim();
  if (s === "SELECT organization_id FROM users WHERE id = ?") {
    const u = userById(params[0]);
    return u ? [{ organization_id: u.organization_id }] : [];
  }
  if (s === "SELECT organization_id FROM api_definitions WHERE id = ?") {
    const a = apiById(params[0]);
    return a ? [{ organization_id: a.organization_id }] : [];
  }
  if (s === "SELECT u.id, u.organization_id, r.name AS role FROM users u JOIN roles r ON u.role_id = r.id WHERE u.id = ?") {
    const u = userById(params[0]);
    return u ? [{ ...u }] : [];
  }
  if (s.startsWith("SELECT COALESCE(u.organization_id, a.organization_id) as organization_id, w.subject_type, w.subject_id FROM access_windows w")) {
    const w = state.windows.find((x) => x.id === Number(params[0]));
    if (!w) return [];
    const org = w.subject_type === "user" ? userById(w.subject_id)?.organization_id : apiById(w.subject_id)?.organization_id;
    return [{ organization_id: org ?? null, subject_type: w.subject_type, subject_id: w.subject_id }];
  }
  if (s === "SELECT subject_type, subject_id, day_of_week, start_time, end_time, is_active FROM access_windows WHERE id = ? FOR UPDATE") {
    const w = state.windows.find((x) => x.id === Number(params[0]));
    if (!w || state.windowGoneAtLock) return [];
    return [{ subject_type: w.subject_type, subject_id: w.subject_id, day_of_week: w.day_of_week, start_time: w.start_time, end_time: w.end_time, is_active: w.is_active }];
  }
  if (s === "INSERT INTO access_windows (subject_type, subject_id, day_of_week, start_time, end_time, is_active, created_UTC) VALUES (?, ?, ?, ?, ?, 1, ?)") {
    const id = state.nextId++;
    const [subject_type, subject_id, day_of_week, start_time, end_time] = params;
    state.windows.push({
      id, subject_type: subject_type as "user" | "api", subject_id: Number(subject_id), day_of_week: Number(day_of_week),
      start_time: asTime(start_time), end_time: asTime(end_time), is_active: 1
    });
    return { insertId: id, affectedRows: 1 };
  }
  let m: RegExpExecArray | null;
  if ((m = /^UPDATE access_windows SET (.+) WHERE id = \?$/.exec(s))) {
    const p = [...params];
    const w = state.windows.find((x) => x.id === Number(p.pop()));
    if (!w) return { affectedRows: 0 };
    for (const assignment of m[1].split(", ")) {
      const [column, value] = assignment.split(" = ");
      const v = value === "?" ? p.shift() : Number(value);
      if (column === "day_of_week") w.day_of_week = Number(v);
      else if (column === "start_time") w.start_time = asTime(v);
      else if (column === "end_time") w.end_time = asTime(v);
      else if (column === "is_active") w.is_active = Number(v);
      else throw new Error(`fake db: unexpected window column: ${column}`);
    }
    return { affectedRows: 1 };
  }
  if (s === "SELECT u.organization_id as userOrg, a.organization_id as apiOrg FROM users u JOIN api_definitions a ON a.id = ? WHERE u.id = ?") {
    const a = apiById(params[0]);
    const u = userById(params[1]);
    return a && u ? [{ userOrg: u.organization_id, apiOrg: a.organization_id }] : [];
  }
  if (s === "INSERT IGNORE INTO user_api_permissions (user_id, api_id, created_UTC) VALUES (?, ?, ?)") {
    const [userId, apiId] = params.map(Number);
    if (state.perms.some((p) => p.user_id === userId && p.api_id === apiId)) return { affectedRows: 0, insertId: 0 };
    const id = state.nextId++;
    state.perms.push({ id, user_id: userId, api_id: apiId });
    return { affectedRows: 1, insertId: id };
  }
  if ((m = /^SELECT id FROM user_api_permissions WHERE user_id = \? AND api_id = \? (FOR UPDATE|LOCK IN SHARE MODE)$/.exec(s))) {
    const p = state.perms.find((x) => x.user_id === Number(params[0]) && x.api_id === Number(params[1]));
    return p ? [{ id: p.id }] : [];
  }
  if (s === "DELETE FROM user_api_permissions WHERE id = ?") {
    const before = state.perms.length;
    state.perms = state.perms.filter((p) => p.id !== Number(params[0]));
    return { affectedRows: before - state.perms.length };
  }
  if (/^SELECT id FROM (audit_actions|audit_entities) WHERE /.test(s)) return [{ id: 1 }];
  if (s.startsWith("INSERT INTO audit_logs ")) { state.audits.push(params); return { affectedRows: 1 }; }
  throw new Error(`fake db: unexpected SQL: ${s}`);
}

const dialect = new MySqlDialect();
const execute = async (sqlText: string, params: unknown[] = []) => [run(sqlText, params), []];
const fakePool = {
  execute,
  query: execute,
  getConnection: async () => {
    let snapshot: { windows: WindowRow[]; perms: PermRow[] } | null = null;
    return {
      execute: async (sqlText: string, params: unknown[] = []) => {
        state.txSql.push(sqlText);
        if (state.deadlockSql !== null && sqlText.startsWith(state.deadlockSql)) {
          state.deadlockSql = null;
          throw Object.assign(new Error("Deadlock found when trying to get lock"), { code: "ER_LOCK_DEADLOCK", errno: 1213 });
        }
        return execute(sqlText, params);
      },
      beginTransaction: async () => {
        state.tx.push("begin");
        snapshot = { windows: state.windows.map((w) => ({ ...w })), perms: state.perms.map((p) => ({ ...p })) };
      },
      commit: async () => { state.tx.push("commit"); snapshot = null; },
      rollback: async () => {
        state.tx.push("rollback");
        if (snapshot) { state.windows = snapshot.windows; state.perms = snapshot.perms; }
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

const { windowsPlugin } = await import("./windows");
const { permissionsPlugin } = await import("./permissions");

let caller: AuthUser | null = null;
const app = new Elysia()
  .derive({ as: "global" }, () => ({
    authUser: caller,
    _authError: { code: "AUTH_REQUIRED", message: "Authorization required", details: {} }
  }))
  .use(windowsPlugin)
  .use(permissionsPlugin);

function as(user: UserRow) {
  caller = { id: user.id, role: user.role, organizationId: user.organization_id };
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

/** target_id, metadata and changes of an audit row (params as logAudit binds them). */
function audit(i: number) {
  const p = state.audits[i];
  return { targetId: p[4], metadata: JSON.parse(String(p[5])), changes: p[6] === null ? null : JSON.parse(String(p[6])) };
}

/** No plain read before the last locking read in a transaction (ER_CHECKREAD). */
function expectLockingReadsFirst() {
  const reads = state.txSql.filter((s) => s.startsWith("SELECT"));
  const locking = reads.map((s) => /FOR UPDATE|LOCK IN SHARE MODE/.test(s));
  expect(locking.every(Boolean)).toBe(true);
}

beforeEach(() => {
  resetState();
  caller = null;
  as(U.acmeAdmin);
});

describe("window audits", () => {
  test("create: before null, after the row as stored", async () => {
    const res = await call("POST", "/windows", { subjectType: "user", subjectId: U.acmeUser.id, dayOfWeek: 3, startTime: "09:00", endTime: "12:30" });
    expect(res.status).toBe(201);
    expect(state.tx).toEqual(["begin", "commit", "release"]);
    const a = audit(0);
    expect(a.targetId).toBe(res.body.id);
    expect(a.changes).toEqual({
      subjectType: { before: null, after: "user" },
      subjectId: { before: null, after: U.acmeUser.id },
      dayOfWeek: { before: null, after: 3 },
      startTime: { before: null, after: "09:00:00" },
      endTime: { before: null, after: "12:30:00" },
      isActive: { before: null, after: true }
    });
    expect(a.metadata).toMatchObject({ subjectType: "user", dayOfWeek: 3 });
  });

  test("update: only the changed fields, before read under the row lock", async () => {
    const res = await call("PUT", "/windows/20", { startTime: "07:00", endTime: "17:00", dayOfWeek: 2 });
    expect(res.status).toBe(200);
    expect(state.windows[0]).toMatchObject({ day_of_week: 2, start_time: "07:00:00", end_time: "17:00:00" });
    const a = audit(0);
    expect(a.targetId).toBe(20);
    // endTime was already 17:00:00: not a change.
    expect(a.changes).toEqual({
      dayOfWeek: { before: 1, after: 2 },
      startTime: { before: "08:00:00", after: "07:00:00" }
    });
    expect(state.txSql[0]).toBe("SELECT subject_type, subject_id, day_of_week, start_time, end_time, is_active FROM access_windows WHERE id = ? FOR UPDATE");
    expect(state.txSql[1]).toStartWith("UPDATE access_windows SET ");
    expectLockingReadsFirst();
  });

  test("update of isActive, and archive / unarchive record isActive", async () => {
    expect((await call("PUT", "/windows/20", { isActive: false })).status).toBe(200);
    expect(audit(0).changes).toEqual({ isActive: { before: true, after: false } });

    expect((await call("POST", "/windows/20/unarchive")).status).toBe(200);
    expect(audit(1).changes).toEqual({ isActive: { before: false, after: true } });

    expect((await call("POST", "/windows/20/archive")).status).toBe(200);
    expect(audit(2).changes).toEqual({ isActive: { before: true, after: false } });
    expect(audit(2).targetId).toBe(20);

    // Archiving an archived window changes nothing: still audited, empty changes.
    expect((await call("POST", "/windows/20/archive")).status).toBe(200);
    expect(audit(3).changes).toEqual({});
    expectLockingReadsFirst();
  });

  test("a deadlock re-runs the update once: one audit, after the commit", async () => {
    state.deadlockSql = "UPDATE access_windows";
    expect((await call("POST", "/windows/20/archive")).status).toBe(200);
    expect(state.tx).toEqual(["begin", "rollback", "release", "begin", "commit", "release"]);
    expect(state.audits).toHaveLength(1);
    expect(audit(0).changes).toEqual({ isActive: { before: true, after: false } });
  });

  test("a window gone before the lock answers 404, nothing audited", async () => {
    // The scope read sees it; the row is gone by the time of the lock.
    state.windowGoneAtLock = true;
    const res = await call("POST", "/windows/20/archive");
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("NOT_FOUND");
    expect(state.audits).toEqual([]);
    expect(state.tx).toEqual(["begin", "rollback", "release"]);
  });
});

describe("permission audits", () => {
  test("assign: before null, after userId and apiId; target is the permission row", async () => {
    const res = await call("POST", "/permissions/assign", { userId: U.acmeUser.id, apiId: 2 });
    expect(res.status).toBe(200);
    const created = state.perms.find((p) => p.api_id === 2)!;
    const a = audit(0);
    expect(a.targetId).toBe(created.id);
    expect(a.changes).toEqual({
      userId: { before: null, after: U.acmeUser.id },
      apiId: { before: null, after: 2 }
    });
    expect(a.metadata).toEqual({ userId: U.acmeUser.id, apiId: 2 });
    expect(state.tx).toEqual(["begin", "commit", "release"]);
    // The insert comes first: no gap-locking read before it.
    expect(state.txSql).toEqual(["INSERT IGNORE INTO user_api_permissions (user_id, api_id, created_UTC) VALUES (?, ?, ?)"]);
  });

  test("assigning an existing permission changes nothing: empty changes, the existing row as target", async () => {
    expect((await call("POST", "/permissions/assign", { userId: U.acmeUser.id, apiId: 1 })).status).toBe(200);
    expect(state.perms).toHaveLength(1);
    expect(audit(0).targetId).toBe(7);
    expect(audit(0).changes).toEqual({});
    expect(state.txSql[1]).toBe("SELECT id FROM user_api_permissions WHERE user_id = ? AND api_id = ? LOCK IN SHARE MODE");
  });

  test("unassign: before userId and apiId, after null; the row is locked before the delete", async () => {
    const res = await call("POST", "/permissions/unassign", { userId: U.acmeUser.id, apiId: 1 });
    expect(res.status).toBe(200);
    expect(state.perms).toEqual([]);
    const a = audit(0);
    expect(a.targetId).toBe(7);
    expect(a.changes).toEqual({
      userId: { before: U.acmeUser.id, after: null },
      apiId: { before: 1, after: null }
    });
    expect(state.txSql).toEqual([
      "SELECT id FROM user_api_permissions WHERE user_id = ? AND api_id = ? FOR UPDATE",
      "DELETE FROM user_api_permissions WHERE id = ?"
    ]);
  });

  test("unassigning a missing permission changes nothing: empty changes, no target", async () => {
    expect((await call("POST", "/permissions/unassign", { userId: U.acmeUser.id, apiId: 2 })).status).toBe(200);
    expect(audit(0).targetId).toBeNull();
    expect(audit(0).changes).toEqual({});
  });

  test("a deadlock re-runs the unassign once: one audit with the deleted row", async () => {
    state.deadlockSql = "DELETE FROM user_api_permissions";
    expect((await call("POST", "/permissions/unassign", { userId: U.acmeUser.id, apiId: 1 })).status).toBe(200);
    expect(state.tx).toEqual(["begin", "rollback", "release", "begin", "commit", "release"]);
    expect(state.perms).toEqual([]);
    expect(state.audits).toHaveLength(1);
    expect(audit(0).changes.apiId).toEqual({ before: 1, after: null });
  });

  test("refused requests write nothing and audit nothing", async () => {
    as(U.acmeUser);
    expect((await call("POST", "/permissions/assign", { userId: U.acmeUser.id, apiId: 2 })).status).toBe(403);
    expect(state.audits).toEqual([]);
    expect(state.tx).toEqual([]);
  });
});
