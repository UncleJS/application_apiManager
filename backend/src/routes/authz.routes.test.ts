// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
/**
 * Route-level authorization tests.
 *
 * The real Elysia route plugins run against an in-memory fake of the database
 * (`db/client` is replaced with mock.module). The fake answers the exact SQL the
 * routes send and throws on anything it doesn't recognise, so a changed query
 * shows up as a failing test instead of a silent pass. The caller is injected
 * with a derive in place of the session middleware.
 */
import { beforeEach, describe, expect, mock, test } from "bun:test";
import { Elysia } from "elysia";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import { DrizzleQueryError, type SQL } from "drizzle-orm";
import type { AuthUser } from "../middleware/authenticate";

// ── fixtures ──────────────────────────────────────────────────────────────────
type UserRow = { id: number; organization_id: number; role: string };
type ApiRow = {
  id: number;
  organization_id: number;
  name: string;
  base_path: string;
  target_url: string;
  is_public: number;
  is_enabled: number;
  always_on: number;
  created_UTC: string;
  updated_UTC: string;
};
type LogRow = { organization_id: number; user_id: number };

const GLOBAL = 1;
const ACME = 2;
const GLOBEX = 3;
const ORG_NAMES: Record<number, string> = { [GLOBAL]: "Global", [ACME]: "Acme", [GLOBEX]: "Globex" };
const ROLE_IDS: Record<number, string> = { 1: "global_admin", 2: "org_admin", 3: "user" };

const U = {
  globalAdmin: { id: 1, organization_id: GLOBAL, role: "global_admin" },
  acmeAdmin: { id: 2, organization_id: ACME, role: "org_admin" },
  acmeUser: { id: 3, organization_id: ACME, role: "user" },
  globexAdmin: { id: 4, organization_id: GLOBEX, role: "org_admin" },
  acmeAdmin2: { id: 5, organization_id: ACME, role: "org_admin" },
  // A global admin whose home org is Acme: the org check alone would let acme-admin act on it.
  acmeGlobalAdmin: { id: 6, organization_id: ACME, role: "global_admin" }
} satisfies Record<string, UserRow>;

const TS = "2026-01-01 00:00:00";
function api(id: number, organization_id: number, base_path: string, is_enabled = 1): ApiRow {
  return {
    id, organization_id, name: `api-${id}`, base_path,
    target_url: `https://93.184.215.14/upstream/${id}`,
    is_public: 0, is_enabled, always_on: 0, created_UTC: TS, updated_UTC: TS
  };
}

type State = {
  users: UserRow[];
  apis: ApiRow[];
  sessions: { id: number; user_id: number }[];
  windows: { id: number; subject_type: "user" | "api"; subject_id: number }[];
  logs: LogRow[];
  perms: { user_id: number; api_id: number }[];
  accessLogs: { organization_id: number; api_id: number; status: number; deny_reason_id: unknown }[];
  writes: string[];
  /** Named-lock and connection events, in order: lock, unlock, release, destroy. */
  lockEvents: string[];
  /** When true, GET_LOCK times out (returns 0). */
  lockBusy: boolean;
  /** Transaction events (begin, commit, rollback, release) and the SQL run inside. */
  txEvents: string[];
  txSql: string[];
  /** SQL (a prefix of the normalised text) that throws failError when run: a failure mid-transaction. */
  failSql: string | null;
  failError: unknown;
  /** When set, the users row read under the lock shows this org (a move that committed meanwhile). */
  lockedOrgId: number | null;
};
let state: State;

function resetState() {
  state = {
    users: Object.values(U).map((u) => ({ ...u })),
    apis: [
      api(1, ACME, "/acme/orders"),
      { ...api(2, ACME, "/acme/my_api"), is_public: 1 },
      api(3, GLOBEX, "/globex/billing"),
      api(4, ACME, "/acme/legacy", 0) // archived
    ],
    sessions: [
      { id: 10, user_id: U.acmeGlobalAdmin.id },
      { id: 11, user_id: U.acmeAdmin2.id },
      { id: 12, user_id: U.acmeUser.id },
      { id: 13, user_id: U.acmeAdmin.id },
      { id: 14, user_id: U.globalAdmin.id }
    ],
    windows: [
      { id: 20, subject_type: "user", subject_id: U.acmeGlobalAdmin.id },
      { id: 21, subject_type: "user", subject_id: U.acmeAdmin2.id },
      { id: 22, subject_type: "user", subject_id: U.acmeUser.id }
    ],
    logs: [
      { organization_id: ACME, user_id: U.acmeUser.id },
      { organization_id: ACME, user_id: U.acmeAdmin.id },
      { organization_id: ACME, user_id: U.acmeAdmin.id },
      { organization_id: GLOBEX, user_id: U.globexAdmin.id }
    ],
    // acme-user is assigned api 1; api 2 is public; api 4 is neither.
    perms: [
      { user_id: U.acmeUser.id, api_id: 1 },
      { user_id: U.acmeAdmin.id, api_id: 4 }
    ],
    accessLogs: [],
    writes: [],
    lockEvents: [],
    lockBusy: false,
    txEvents: [],
    txSql: [],
    failSql: null,
    failError: null,
    lockedOrgId: null
  };
}
resetState();

// ── fake database ─────────────────────────────────────────────────────────────
const userById = (id: unknown) => state.users.find((u) => u.id === Number(id));
const apiById = (id: unknown) => state.apis.find((a) => a.id === Number(id));

function aggregate(rows: LogRow[], key: (r: LogRow) => Record<string, unknown>) {
  const groups = new Map<string, { head: Record<string, unknown>; count: number }>();
  for (const row of rows) {
    const head = key(row);
    const k = JSON.stringify(head);
    const g = groups.get(k) ?? { head, count: 0 };
    g.count += 1;
    groups.set(k, g);
  }
  const zero = {
    request_bytes_allowed: 0, response_bytes_allowed: 0, response_header_bytes_allowed: 0,
    request_bytes_denied: 0, response_bytes_denied: 0, response_header_bytes_denied: 0,
    request_bytes_total: 0, response_bytes_total: 0, response_header_bytes_total: 0
  };
  return [...groups.values()].map((g) => ({ ...g.head, allowed_count: g.count, denied_count: 0, total_count: g.count, ...zero }));
}

// Projects an API row through a select list such as "a.id, a.name, o.name as organization_name".
function projectApi(selectList: string, row: ApiRow): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const item of selectList.split(",").map((s) => s.trim())) {
    const m = /^(a|o)\.(\*|\w+)(?: as (\w+))?$/i.exec(item);
    if (!m) throw new Error(`fake db: unsupported select item ${item}`);
    const [, table, column, alias] = m;
    if (table === "a" && column === "*") Object.assign(out, row);
    else if (table === "a") out[alias ?? column] = (row as Record<string, unknown>)[column];
    else out[alias ?? column] = ORG_NAMES[row.organization_id];
  }
  return out;
}

function run(rawSql: string, params: unknown[]): unknown {
  const s = rawSql.replace(/\s+/g, " ").trim();
  let m: RegExpExecArray | null;
  if (state.failSql !== null && s.startsWith(state.failSql)) throw state.failError ?? new Error("fake db: injected failure");
  if (s === "SELECT organization_id, status_id, password_hash FROM users WHERE id = ? FOR UPDATE") {
    const u = userById(params[0]);
    return u ? [{ organization_id: state.lockedOrgId ?? u.organization_id, status_id: 1, password_hash: "x" }] : [];
  }
  if (s === "SELECT username, organization_id, role_id, status_id, password_hash, must_change_password FROM users WHERE id = ? FOR UPDATE") {
    const u = userById(params[0]);
    const roleId = Number(Object.keys(ROLE_IDS).find((k) => ROLE_IDS[Number(k)] === u?.role));
    return u ? [{ username: `user-${u.id}`, organization_id: state.lockedOrgId ?? u.organization_id, role_id: roleId, status_id: 1, password_hash: "x", must_change_password: 0 }] : [];
  }
  if (s === "SELECT name FROM user_statuses WHERE id = ?") {
    return [{ name: Number(params[0]) === 2 ? "archived" : "active" }];
  }
  if (s === "SELECT revoked_UTC AS revoked_utc FROM sessions WHERE id = ? FOR UPDATE") {
    return state.sessions.some((x) => x.id === Number(params[0])) ? [{ revoked_utc: null }] : [];
  }

  if (/^SELECT u\.id, u\.organization_id, r\.name AS role FROM users u JOIN roles r ON u\.role_id = r\.id WHERE u\.id = \?$/.test(s)) {
    const u = userById(params[0]);
    return u ? [{ ...u }] : [];
  }
  if (/^SELECT u\.id, u\.organization_id, r\.name AS role FROM sessions s JOIN users u ON s\.user_id = u\.id JOIN roles r ON u\.role_id = r\.id WHERE s\.id = \?$/.test(s)) {
    const sess = state.sessions.find((x) => x.id === Number(params[0]));
    const u = sess && userById(sess.user_id);
    return u ? [{ ...u }] : [];
  }
  if (s === "SELECT organization_id FROM users WHERE id = ?") {
    const u = userById(params[0]);
    return u ? [{ organization_id: u.organization_id }] : [];
  }
  if (s === "SELECT name FROM roles WHERE id = ?") {
    const name = ROLE_IDS[Number(params[0])];
    return name ? [{ name }] : [];
  }
  if (s === "SELECT GET_LOCK(?, ?) AS acquired") {
    expect(params).toEqual(["api_base_path", 5]);
    state.lockEvents.push(state.lockBusy ? "lock-timeout" : "lock");
    return [{ acquired: state.lockBusy ? 0 : 1 }];
  }
  if (s === "SELECT RELEASE_LOCK(?)") {
    state.lockEvents.push("unlock");
    return [{ released: 1 }];
  }
  if (s === "SELECT organization_id, base_path FROM api_definitions WHERE id = ?") {
    const a = apiById(params[0]);
    return a ? [{ organization_id: a.organization_id, base_path: a.base_path }] : [];
  }
  if (s === "SELECT id, organization_id, base_path FROM api_definitions ORDER BY id") {
    return state.apis.map(({ id, organization_id, base_path }) => ({ id, organization_id, base_path }));
  }
  if (s.startsWith("INSERT INTO users ")) {
    const [username, , organization_id, role_id] = params;
    const id = 200 + state.users.length;
    state.users.push({ id, organization_id: Number(organization_id), role: ROLE_IDS[Number(role_id)] });
    state.writes.push(`${s} ${username}`);
    return { affectedRows: 1, insertId: id };
  }
  if (s === "SELECT id FROM users WHERE username = ?") {
    return [{ id: state.users[state.users.length - 1].id }];
  }
  if (s === "SELECT id FROM deny_reasons WHERE code = ?") {
    return params[0] === "BASE_PATH_OWNERSHIP_CONFLICT" ? [{ id: 77 }] : [];
  }
  if (s.startsWith("INSERT INTO access_logs ")) {
    const [organization_id, , api_id, , , status, , , , , , deny_reason_id] = params;
    state.accessLogs.push({ organization_id: Number(organization_id), api_id: Number(api_id), status: Number(status), deny_reason_id });
    return { affectedRows: 1 };
  }
  if ((m = /^SELECT s\.id, s\.user_id, u\.username, .+ FROM sessions s JOIN users u ON s\.user_id = u\.id JOIN organizations o ON u\.organization_id = o\.id JOIN roles r ON u\.role_id = r\.id WHERE (.+) ORDER BY s\.last_activity_UTC DESC LIMIT \?$/.exec(s))) {
    // Evaluates the WHERE conditions the route builds, consuming params in order.
    let i = 0;
    const checks = m[1].split(" AND ").map((cond) => {
      if (cond === "1=1") return () => true;
      const value = params[i++];
      if (cond === "u.organization_id = ?") return (u: UserRow) => u.organization_id === Number(value);
      if (cond === "s.user_id = ?") return (_u: UserRow, sid: number) => sid === Number(value);
      if (cond === "(r.name = 'user' OR s.user_id = ?)") return (u: UserRow, sid: number) => u.role === "user" || sid === Number(value);
      throw new Error(`fake db: unsupported sessions condition ${cond}`);
    });
    return state.sessions
      .map((sess) => ({ sess, u: userById(sess.user_id)! }))
      .filter(({ sess, u }) => checks.every((check) => check(u, sess.user_id)))
      .map(({ sess, u }) => ({
        id: sess.id, user_id: u.id, username: `user-${u.id}`, organization_id: u.organization_id,
        organization_name: ORG_NAMES[u.organization_id], role: u.role,
        created_at_utc: TS, last_activity_utc: TS, expires_at_utc: TS, revoked_at_utc: null, user_agent: null, client_ip: null
      }));
  }
  if (s === "SELECT id, organization_id, base_path FROM api_definitions WHERE organization_id <> ?") {
    return state.apis.filter((a) => a.organization_id !== Number(params[0])).map(({ id, organization_id, base_path }) => ({ id, organization_id, base_path }));
  }
  if (s === "SELECT organization_id FROM api_definitions WHERE id = ?") {
    const a = apiById(params[0]);
    return a ? [{ organization_id: a.organization_id }] : [];
  }
  if (s === "SELECT organization_id, name, base_path, target_url, is_public, is_enabled, always_on FROM api_definitions WHERE id = ? FOR UPDATE") {
    const a = apiById(params[0]);
    return a ? [{ organization_id: a.organization_id, name: a.name, base_path: a.base_path, target_url: a.target_url, is_public: a.is_public, is_enabled: a.is_enabled, always_on: a.always_on }] : [];
  }
  if (s === "SELECT base_path FROM api_definitions WHERE id = ?") {
    const a = apiById(params[0]);
    return a ? [{ base_path: a.base_path }] : [];
  }
  if ((m = /^SELECT id, organization_id, name, base_path, target_url, is_public, is_enabled, always_on FROM api_definitions WHERE base_path IN \(([?, ]+)\)$/.exec(s))) {
    // Simulates the OLD case-insensitive collation on purpose: the code must
    // not rely on the database for case-sensitivity.
    const wanted = params.map((p) => String(p).toLowerCase());
    return state.apis.filter((a) => wanted.includes(a.base_path.toLowerCase())).map((a) => ({ ...a }));
  }
  if (s.startsWith("INSERT INTO api_definitions ")) {
    const [organization_id, name, base_path, target_url, is_public, is_enabled, always_on] = params;
    if (state.apis.some((a) => a.base_path === base_path)) {
      throw Object.assign(new Error("dup"), { code: "ER_DUP_ENTRY" });
    }
    const id = 100 + state.apis.length;
    state.apis.push({
      id, organization_id: Number(organization_id), name: String(name),
      base_path: String(base_path), target_url: String(target_url), is_public: Number(is_public),
      is_enabled: Number(is_enabled), always_on: Number(always_on), created_UTC: TS, updated_UTC: TS
    });
    state.writes.push(s);
    return { affectedRows: 1, insertId: id };
  }
  if ((m = /^SELECT (DISTINCT )?(.+?) FROM api_definitions a JOIN organizations o ON a\.organization_id = o\.id ?(.*?) ORDER BY a\.id ASC LIMIT \?$/.exec(s))) {
    // Applies each scoping the route can send; an unknown WHERE fails the test
    // instead of returning every row.
    const [, , selectList, scope] = m;
    const limit = Number(params[params.length - 1]);
    let rows: ApiRow[];
    if (scope === "") {
      rows = state.apis;
    } else if (scope === "WHERE a.organization_id = ?") {
      rows = state.apis.filter((a) => a.organization_id === Number(params[0]));
    } else if (scope === "LEFT JOIN user_api_permissions p ON a.id = p.api_id AND p.user_id = ? WHERE a.organization_id = ? AND (a.is_public = 1 OR p.user_id IS NOT NULL)") {
      const [userId, orgId] = params.map(Number);
      rows = state.apis.filter(
        (a) =>
          a.organization_id === orgId &&
          (a.is_public === 1 || state.perms.some((p) => p.user_id === userId && p.api_id === a.id))
      );
    } else {
      throw new Error(`fake db: unsupported api list scope: ${scope}`);
    }
    return rows.slice(0, limit).map((a) => projectApi(selectList, a));
  }
  if (/^SELECT u\.organization_id as userOrg, a\.organization_id as apiOrg FROM users u JOIN api_definitions a ON a\.id = \? WHERE u\.id = \?$/.test(s)) {
    const a = apiById(params[0]);
    const u = userById(params[1]);
    return a && u ? [{ userOrg: u.organization_id, apiOrg: a.organization_id }] : [];
  }
  if (/^SELECT COALESCE\(u\.organization_id, a\.organization_id\) as organization_id, w\.subject_type, w\.subject_id FROM access_windows w/.test(s)) {
    const w = state.windows.find((x) => x.id === Number(params[0]));
    if (!w) return [];
    const org = w.subject_type === "user" ? userById(w.subject_id)?.organization_id : apiById(w.subject_id)?.organization_id;
    return [{ organization_id: org ?? null, subject_type: w.subject_type, subject_id: w.subject_id }];
  }
  if (s === "SELECT subject_type, subject_id, day_of_week, start_time, end_time, is_active FROM access_windows WHERE id = ? FOR UPDATE") {
    const w = state.windows.find((x) => x.id === Number(params[0]));
    return w ? [{ subject_type: w.subject_type, subject_id: w.subject_id, day_of_week: 1, start_time: "08:00:00", end_time: "17:00:00", is_active: 1 }] : [];
  }
  if (/^SELECT id FROM user_api_permissions WHERE user_id = \? AND api_id = \? (FOR UPDATE|LOCK IN SHARE MODE)$/.test(s)) {
    return [{ id: 1 }];
  }
  if (/^SELECT id, subject_type, subject_id, day_of_week, start_time, end_time, is_active, created_UTC AS created_at_utc FROM access_windows WHERE subject_type = \? AND subject_id = \? ORDER BY id ASC LIMIT \?$/.test(s)) {
    return state.windows
      .filter((w) => w.subject_type === params[0] && w.subject_id === Number(params[1]))
      .map((w) => ({ id: w.id, subject_type: w.subject_type, subject_id: w.subject_id, day_of_week: 1, start_time: "08:00:00", end_time: "17:00:00", is_active: 1, created_at_utc: TS }));
  }
  if (/^SELECT id FROM (user_statuses|audit_actions|audit_entities) WHERE /.test(s)) {
    return [{ id: 1 }];
  }
  if (/^INSERT (IGNORE )?INTO (audit_logs|audit_actions|audit_entities) /.test(s)) {
    return { affectedRows: 1 };
  }
  if (/^(UPDATE |DELETE FROM |INSERT IGNORE INTO user_api_permissions |INSERT INTO access_windows )/.test(s)) {
    state.writes.push(s);
    return { affectedRows: 1, insertId: 99 };
  }
  if ((m = /FROM access_logs l JOIN (organizations o|users u) .*WHERE l\.created_UTC BETWEEN \? AND \? AND \(\? = 'global_admin' OR (?:l|u)\.organization_id = \?\) AND \(\? IS NULL OR l\.user_id = \?\)/.exec(s))) {
    const [, , role, orgId, ownUser] = params;
    const rows = state.logs.filter((l) => {
      const org = m![1].startsWith("users") ? userById(l.user_id)?.organization_id : l.organization_id;
      return (role === "global_admin" || org === Number(orgId)) && (ownUser === null || l.user_id === Number(ownUser));
    });
    return m[1].startsWith("organizations")
      ? aggregate(rows, (l) => ({ organization_id: l.organization_id, organization_name: ORG_NAMES[l.organization_id] }))
      : aggregate(rows, (l) => ({ user_id: l.user_id, username: `user-${l.user_id}` }));
  }
  throw new Error(`fake db: unexpected SQL: ${s}`);
}

const dialect = new MySqlDialect();
// When set, INSERTs into users/organizations fail the way drizzle-orm 0.44+ reports a
// duplicate key: a DrizzleQueryError whose `cause` is the mysql2 error.
let wrapDuplicateInserts = false;
const execute = async (sqlText: string, params: unknown[] = []) => [run(sqlText, params), []];
const fakePool = {
  execute,
  query: execute,
  getConnection: async () => {
    // In a transaction, writes are held back until commit and dropped on rollback.
    let held: string[] | null = null;
    let usedTx = false;
    return {
      execute: async (sqlText: string, params: unknown[] = []) => {
        if (held === null) return execute(sqlText, params);
        const before = state.writes.length;
        const result = await execute(sqlText, params);
        held.push(...state.writes.splice(before));
        state.txSql.push(sqlText);
        return result;
      },
      beginTransaction: async () => { held = []; usedTx = true; state.txEvents.push("begin"); },
      commit: async () => { state.writes.push(...(held ?? [])); held = null; state.txEvents.push("commit"); },
      rollback: async () => { held = null; state.txEvents.push("rollback"); },
      release: () => { (usedTx ? state.txEvents : state.lockEvents).push("release"); },
      destroy: () => { state.lockEvents.push("destroy"); }
    };
  }
};
const fakeDb = {
  execute: async (q: SQL) => {
    const { sql: text, params } = dialect.sqlToQuery(q);
    if (wrapDuplicateInserts) {
      if (text.startsWith("INSERT INTO users ") || text.startsWith("INSERT INTO organizations ")) {
        throw new DrizzleQueryError(text, params, Object.assign(new Error("dup"), { code: "ER_DUP_ENTRY" }));
      }
      if (text.startsWith("select `id` from `organization_statuses`") || /FROM organization_statuses/i.test(text)) return [[{ id: 1 }], []];
    }
    return [run(text, params), []];
  }
};
mock.module("../db/client", () => ({ db: fakeDb, pool: fakePool }));

const { usersPlugin } = await import("./users");
const { orgsPlugin } = await import("./orgs");
const { sessionsPlugin } = await import("./sessions");
const { apisPlugin } = await import("./apis");
const { reportsPlugin } = await import("./reports");
const { permissionsPlugin } = await import("./permissions");
const { windowsPlugin } = await import("./windows");
const { getMatchingApi, reportBasePathOverlaps } = await import("../access");
const { handleProxy } = await import("../proxy");

// ── app under test ────────────────────────────────────────────────────────────
let caller: AuthUser | null = null;
const app = new Elysia()
  .derive({ as: "global" }, () => ({
    authUser: caller,
    _authError: { code: "AUTH_REQUIRED", message: "Authorization required", details: {} }
  }))
  .use(usersPlugin)
  .use(orgsPlugin)
  .use(sessionsPlugin)
  .use(apisPlugin)
  .use(reportsPlugin)
  .use(permissionsPlugin)
  .use(windowsPlugin);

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

beforeEach(() => {
  resetState();
  caller = null;
  wrapDuplicateInserts = false;
});

// ── base-path ownership ───────────────────────────────────────────────────────
describe("API base-path ownership", () => {
  const create = (basePath: string, organizationId = GLOBEX) =>
    call("POST", "/apis", { organizationId, name: "Attack", basePath, targetUrl: "https://93.184.215.14/x", isPublic: true });

  test("another org cannot create a path nested under, above, or equal to an owned one", async () => {
    as(U.globexAdmin);
    for (const path of ["/acme/orders/v1", "/acme", "/acme/orders", "/ACME/Orders/v1", "/acme/legacy/v2"]) {
      const res = await create(path);
      expect(res.status).toBe(409);
      expect(res.body.message).toBe("Base path conflicts with an existing API");
      expect(JSON.stringify(res.body)).not.toContain("/acme");
    }
    expect(state.writes).toEqual([]);
  });

  test("a global admin is held to the same rule", async () => {
    as(U.globalAdmin);
    expect((await create("/acme/orders/v1", GLOBEX)).status).toBe(409);
  });

  test("the owning org may nest, and unrelated paths are accepted", async () => {
    as(U.acmeAdmin);
    expect((await create("/acme/orders/v2", ACME)).status).toBe(201);
    as(U.globexAdmin);
    expect((await create("/acme-orders", GLOBEX)).status).toBe(201);
    expect((await create("/globex/new", GLOBEX)).status).toBe(201);
  });

  test("update cannot move a path under another org's path", async () => {
    as(U.globexAdmin);
    const res = await call("PUT", "/apis/3", { basePath: "/acme/orders/billing" });
    expect(res.status).toBe(409);
    expect(res.body.message).toBe("Base path conflicts with an existing API");
  });

  test("moving an API to another org re-checks ownership", async () => {
    state.apis.push(api(50, ACME, "/acme/orders/v2")); // same-org nesting under /acme/orders
    as(U.globalAdmin);
    // /acme/orders/v2 would then sit inside Acme's /acme/orders while owned by Globex.
    expect((await call("PUT", "/apis/50", { organizationId: GLOBEX })).status).toBe(409);
    // /acme/my_api overlaps nothing else, so it can move.
    expect((await call("PUT", "/apis/2", { organizationId: GLOBEX })).status).toBe(200);
  });

  test("updating an API to its own current path is not a conflict", async () => {
    as(U.acmeAdmin);
    expect((await call("PUT", "/apis/1", { basePath: "/acme/orders", name: "Renamed" })).status).toBe(200);
  });
});

describe("gateway base-path matching", () => {
  test("_ is not a wildcard", async () => {
    expect(await getMatchingApi("/acme/myXapi/1")).toBeNull();
    expect((await getMatchingApi("/acme/my_api/1"))?.id).toBe(2);
  });

  test("matching is case-sensitive even if the collation is not", async () => {
    expect(await getMatchingApi("/ACME/orders/1")).toBeNull();
    expect(await getMatchingApi("/acme/Orders")).toBeNull();
    expect((await getMatchingApi("/acme/orders/1"))?.id).toBe(1);
  });

  test("the longest base path wins", async () => {
    state.apis.push(api(60, ACME, "/acme/orders/v2"));
    expect((await getMatchingApi("/acme/orders/v2/x"))?.id).toBe(60);
    expect((await getMatchingApi("/acme/orders/v3"))?.id).toBe(1);
  });
});

// ── org_admin vs global_admin / peer org_admin ────────────────────────────────
describe("org_admin cannot act on global admins or peer org admins", () => {
  const protectedTargets = [
    ["global admin in the same org", U.acmeGlobalAdmin],
    ["global admin in another org", U.globalAdmin],
    ["peer org admin", U.acmeAdmin2]
  ] as const;

  for (const [label, target] of protectedTargets) {
    test(`edit (password, role, status) of ${label} → 403`, async () => {
      as(U.acmeAdmin);
      expect((await call("PUT", `/users/${target.id}`, { password: "a-new-long-password" })).status).toBe(403);
      expect((await call("PUT", `/users/${target.id}`, { roleId: 3 })).status).toBe(403);
      expect((await call("PUT", `/users/${target.id}`, { username: "renamed" })).status).toBe(403);
      expect(state.writes).toEqual([]);
    });

    test(`archive / unarchive of ${label} → 403`, async () => {
      as(U.acmeAdmin);
      expect((await call("POST", `/users/${target.id}/archive`)).status).toBe(403);
      expect((await call("POST", `/users/${target.id}/unarchive`)).status).toBe(403);
      expect(state.writes).toEqual([]);
    });
  }

  test("revoking a global admin's or peer org admin's session → 403", async () => {
    as(U.acmeAdmin);
    expect((await call("POST", "/sessions/10/revoke")).status).toBe(403);
    expect((await call("POST", "/sessions/11/revoke")).status).toBe(403);
    expect((await call("POST", "/sessions/14/revoke")).status).toBe(403);
    expect(state.writes).toEqual([]);
  });

  test("permissions and user windows of a global admin or peer org admin → 403", async () => {
    as(U.acmeAdmin);
    expect((await call("POST", "/permissions/assign", { userId: U.acmeAdmin2.id, apiId: 1 })).status).toBe(403);
    expect((await call("POST", "/permissions/unassign", { userId: U.acmeGlobalAdmin.id, apiId: 1 })).status).toBe(403);
    expect((await call("POST", "/windows", { subjectType: "user", subjectId: U.acmeAdmin2.id, dayOfWeek: 1, startTime: "08:00", endTime: "17:00" })).status).toBe(403);
    expect((await call("PUT", "/windows/20", { isActive: false })).status).toBe(403);
    expect((await call("POST", "/windows/21/archive")).status).toBe(403);
    expect((await call("POST", "/windows/20/unarchive")).status).toBe(403);
    expect(state.writes).toEqual([]);
  });

  test("an admin password reset revokes the user's gateway API tokens; a rename does not", async () => {
    const revoke = "UPDATE gateway_tokens SET revoked_UTC = ?, revoked_by_user_id = ? WHERE user_id = ? AND revoked_UTC IS NULL";
    as(U.acmeAdmin);
    expect((await call("PUT", `/users/${U.acmeUser.id}`, { username: "acme-user-renamed" })).status).toBe(200);
    expect(state.writes).not.toContain(revoke);
    expect((await call("PUT", `/users/${U.acmeUser.id}`, { password: "a-new-long-password" })).status).toBe(200);
    expect(state.writes).toContain(revoke);
  });

  test("a password reset locks the users row, then updates and revokes in one transaction", async () => {
    as(U.acmeAdmin);
    state.txEvents = [];
    state.txSql = [];
    expect((await call("PUT", `/users/${U.acmeUser.id}`, { password: "a-new-long-password" })).status).toBe(200);
    expect(state.txEvents).toEqual(["begin", "commit", "release"]);
    const sqlIn = state.txSql.map((s) => s.replace(/\s+/g, " ").trim());
    expect(sqlIn[0]).toBe("SELECT username, organization_id, role_id, status_id, password_hash, must_change_password FROM users WHERE id = ? FOR UPDATE");
    expect(sqlIn[1]).toStartWith("UPDATE users SET ");
    expect(sqlIn.slice(2)).toEqual([
      "UPDATE sessions SET revoked_UTC = ? WHERE user_id = ? AND revoked_UTC IS NULL",
      "UPDATE gateway_tokens SET revoked_UTC = ?, revoked_by_user_id = ? WHERE user_id = ? AND revoked_UTC IS NULL"
    ]);
    // Only the users row is locked: no lookup table joined under FOR UPDATE.
    expect(sqlIn.filter((s) => s.includes("FOR UPDATE")).every((s) => !/JOIN|_statuses/.test(s))).toBe(true);
  });

  test("a reset whose token revoke fails rolls everything back and is a 500", async () => {
    as(U.acmeAdmin);
    state.txEvents = [];
    state.failSql = "UPDATE gateway_tokens SET revoked_UTC = ?, revoked_by_user_id = ? WHERE user_id = ? AND revoked_UTC IS NULL";
    const res = await call("PUT", `/users/${U.acmeUser.id}`, { password: "a-new-long-password" });
    expect(res.status).toBe(500);
    expect(state.txEvents).toEqual(["begin", "rollback", "release"]);
    // Neither the new password nor the session revoke reached the database.
    expect(state.writes).toEqual([]);
  });

  test("a duplicate username inside the transaction is 409 and rolls back", async () => {
    as(U.acmeAdmin);
    state.txEvents = [];
    state.failSql = "UPDATE users SET ";
    state.failError = Object.assign(new Error("Duplicate entry"), { code: "ER_DUP_ENTRY" });
    const res = await call("PUT", `/users/${U.acmeUser.id}`, { username: "taken-name", password: "a-new-long-password" });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("CONFLICT");
    expect(state.txEvents).toEqual(["begin", "rollback", "release"]);
    expect(state.writes).toEqual([]);
  });

  test("a user moved to another org after the checks but before the lock: 409, nothing written", async () => {
    as(U.acmeAdmin);
    state.txEvents = [];
    state.lockedOrgId = GLOBEX;
    const res = await call("PUT", `/users/${U.acmeUser.id}`, { password: "a-new-long-password" });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("CONFLICT");
    expect(state.txEvents).toEqual(["begin", "rollback", "release"]);
    expect(state.writes).toEqual([]);
  });

  test("an org_admin still manages plain users in their org, and themselves", async () => {
    as(U.acmeAdmin);
    expect((await call("PUT", `/users/${U.acmeUser.id}`, { password: "a-new-long-password" })).status).toBe(200);
    expect((await call("POST", `/users/${U.acmeUser.id}/archive`)).status).toBe(200);
    expect((await call("POST", `/users/${U.acmeUser.id}/unarchive`)).status).toBe(200);
    expect((await call("POST", "/sessions/12/revoke")).status).toBe(200);
    expect((await call("POST", "/sessions/13/revoke")).status).toBe(200);
    expect((await call("PUT", `/users/${U.acmeAdmin.id}`, { username: "acme-admin-renamed" })).status).toBe(200);
    expect((await call("POST", "/permissions/assign", { userId: U.acmeUser.id, apiId: 1 })).status).toBe(200);
    expect((await call("POST", "/windows/22/archive")).status).toBe(200);
  });

  test("an org_admin cannot promote anyone to global admin", async () => {
    as(U.acmeAdmin);
    expect((await call("PUT", `/users/${U.acmeUser.id}`, { roleId: 1 })).status).toBe(403);
  });

  test("a global admin can manage any of them", async () => {
    as(U.globalAdmin);
    expect((await call("PUT", `/users/${U.acmeGlobalAdmin.id}`, { roleId: 2 })).status).toBe(200);
    expect((await call("POST", `/users/${U.acmeAdmin2.id}/archive`)).status).toBe(200);
    expect((await call("POST", "/sessions/11/revoke")).status).toBe(200);
  });

  test("an org_admin cannot act on users of another org", async () => {
    as(U.globexAdmin);
    expect((await call("PUT", `/users/${U.acmeUser.id}`, { username: "x-renamed" })).status).toBe(403);
    expect((await call("POST", "/sessions/12/revoke")).status).toBe(403);
  });
});

// ── information exposure ──────────────────────────────────────────────────────
describe("API list does not expose target_url to plain users", () => {
  test("plain user: only their org's public APIs and their own assignments", async () => {
    as(U.acmeUser);
    const res = await call("GET", "/apis");
    expect(res.status).toBe(200);
    // 1: assigned to acme-user; 2: public. Not 4 (assigned to acme-admin only),
    // not 3 (Globex). The fake applies the route's p.user_id / org scoping.
    expect(res.body.items.map((i: { id: number }) => i.id)).toEqual([1, 2]);
  });

  test("org_admin lists only their org's APIs", async () => {
    as(U.acmeAdmin);
    const res = await call("GET", "/apis");
    expect(res.body.items.map((i: { id: number }) => i.id)).toEqual([1, 2, 4]);
  });

  test("plain user: no target_url", async () => {
    as(U.acmeUser);
    const res = await call("GET", "/apis");
    expect(res.status).toBe(200);
    expect(res.body.items.length).toBeGreaterThan(0);
    for (const item of res.body.items) {
      expect(item).not.toHaveProperty("target_url");
      expect(item).toHaveProperty("base_path");
    }
  });

  test("admins still get target_url", async () => {
    for (const user of [U.acmeAdmin, U.globalAdmin]) {
      as(user);
      const res = await call("GET", "/apis");
      expect(res.status).toBe(200);
      expect(res.body.items[0]).toHaveProperty("target_url");
    }
  });

  test("GET /windows names the access window time zone", async () => {
    as(U.globalAdmin);
    const w = state.windows[0];
    const res = await call("GET", `/windows?subjectType=${w.subject_type}&subjectId=${w.subject_id}`);
    expect(res.status).toBe(200);
    expect(res.body.timeZone).toBe("Africa/Johannesburg");
    expect(res.body.items.length).toBeGreaterThan(0);
    expect(res.body.items[0].created_at_utc).toMatch(/Z$/);
  });

  test("the *_UTC columns keep their *_at_utc API keys, as ISO 8601 with Z", async () => {
    as(U.globalAdmin);
    const res = await call("GET", "/apis");
    expect(res.status).toBe(200);
    expect(res.body.items[0].created_at_utc).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(res.body.items[0].updated_at_utc).toMatch(/Z$/);
    expect(res.body.items[0]).not.toHaveProperty("created_UTC");
  });
});

describe("reports are scoped by role", () => {
  test("plain user sees only their own traffic", async () => {
    as(U.acmeUser);
    const orgs = await call("GET", "/reports/orgs/weekly");
    expect(orgs.status).toBe(200);
    expect(orgs.body.totals.total_count).toBe(1);
    const users = await call("GET", "/reports/users/monthly");
    expect(users.status).toBe(200);
    expect(users.body.items.map((i: { user_id: number }) => i.user_id)).toEqual([U.acmeUser.id]);
  });

  test("org_admin sees the whole org, not other orgs", async () => {
    as(U.acmeAdmin);
    const orgs = await call("GET", "/reports/orgs/monthly");
    expect(orgs.body.items.map((i: { organization_id: number }) => i.organization_id)).toEqual([ACME]);
    expect(orgs.body.totals.total_count).toBe(3);
    const users = await call("GET", "/reports/users/weekly");
    expect(users.body.items.length).toBe(2);
  });

  test("global_admin sees every org", async () => {
    as(U.globalAdmin);
    const orgs = await call("GET", "/reports/orgs/weekly");
    expect(orgs.body.totals.total_count).toBe(4);
  });
});

// ── overlaps that predate the ownership check ─────────────────────────────────
describe("pre-existing cross-org overlaps", () => {
  // Globex's API nested inside Acme's /acme/orders, as if created before the check.
  const plantOverlap = () => state.apis.push(api(70, GLOBEX, "/acme/orders/v1"));

  async function quietly<T>(fn: () => Promise<T>, sink: string[] = []): Promise<T> {
    const original = console.warn;
    console.warn = (...args: unknown[]) => { sink.push(args.join(" ")); };
    try {
      return await fn();
    } finally {
      console.warn = original;
    }
  }

  test("startup detection reports each pair with both API ids and orgs", async () => {
    plantOverlap();
    state.apis.push(api(71, GLOBEX, "/ACME/MY_API")); // differs from /acme/my_api only by case
    const warnings: string[] = [];
    const pairs = await quietly(() => reportBasePathOverlaps(), warnings);
    expect(pairs.map((p) => [p.outer.id, p.inner.id])).toEqual([[1, 70], [2, 71]]);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("WARN");
    expect(warnings[0]).toContain("api 1 (org 2");
    expect(warnings[0]).toContain("api 70 (org 3");
  });

  test("no overlaps, no warnings (same-org nesting is fine)", async () => {
    state.apis.push(api(72, ACME, "/acme/orders/v2"));
    const warnings: string[] = [];
    expect(await quietly(() => reportBasePathOverlaps(), warnings)).toEqual([]);
    expect(warnings).toEqual([]);
  });

  test("the gateway refuses, rather than routes to, a foreign API nested in another org's path", async () => {
    plantOverlap();
    const warnings: string[] = [];
    const hit = await quietly(() => getMatchingApi("/acme/orders/v1/secret"), warnings);
    expect(hit?.id).toBe(1); // attributed to the namespace owner, not to api 70
    expect(hit?.ownership_conflict).toBe(true);
    expect(warnings[0]).toContain("ownership conflict");
    expect((await quietly(() => getMatchingApi("/acme/orders/v1")))?.ownership_conflict).toBe(true);

    const set: { status?: number | string; headers: Record<string, string | number> } = { headers: {} };
    const body = await quietly(() =>
      handleProxy({ request: new Request("http://test/acme/orders/v1/secret"), set, headers: {} })
    );
    expect(set.status).toBe(403);
    expect((body as { code: string }).code).toBe("BASE_PATH_OWNERSHIP_CONFLICT");
    expect(state.accessLogs).toEqual([{ organization_id: ACME, api_id: 1, status: 403, deny_reason_id: 77 }]);

    // Paths outside the foreign API still route normally to the owner.
    const ok = await getMatchingApi("/acme/orders/2");
    expect(ok?.id).toBe(1);
    expect(ok?.ownership_conflict).toBeUndefined();
  });

  test("same-org nesting routes to the nested API with no conflict", async () => {
    state.apis.push(api(73, ACME, "/acme/orders/v2"));
    const hit = await getMatchingApi("/acme/orders/v2/x");
    expect(hit?.id).toBe(73);
    expect(hit?.ownership_conflict).toBeUndefined();
  });

  test("the victim can still update its API when path and org are unchanged", async () => {
    plantOverlap();
    as(U.acmeAdmin);
    expect((await call("PUT", "/apis/1", { name: "Orders renamed" })).status).toBe(200);
    expect((await call("PUT", "/apis/1", { basePath: "/acme/orders", isPublic: true })).status).toBe(200);
    expect((await call("PUT", "/apis/1", { organizationId: ACME })).status).toBe(200);
    // None of these needed the ownership check, so no lock was taken.
    expect(state.lockEvents).toEqual([]);
    // An actual path change is still checked.
    as(U.globexAdmin);
    expect((await call("PUT", "/apis/70", { basePath: "/acme/orders/v9" })).status).toBe(409);
  });
});

// ── check-then-write runs under the named lock ────────────────────────────────
describe("base-path writes are serialised by GET_LOCK", () => {
  const create = (basePath: string, organizationId: number) =>
    call("POST", "/apis", { organizationId, name: "Locked", basePath, targetUrl: "https://93.184.215.14/x", isPublic: false });

  test("create: lock, check + insert, unlock, release", async () => {
    as(U.acmeAdmin);
    expect((await create("/acme/new", ACME)).status).toBe(201);
    expect(state.lockEvents).toEqual(["lock", "unlock", "release"]);
  });

  test("conflict and path-changing update also release the lock", async () => {
    as(U.globexAdmin);
    expect((await create("/acme/orders/x", GLOBEX)).status).toBe(409);
    expect((await call("PUT", "/apis/3", { basePath: "/globex/billing2" })).status).toBe(200);
    // The update runs in a transaction on the lock's connection, so the fake
    // records that connection's release with the transaction events.
    expect(state.lockEvents).toEqual(["lock", "unlock", "release", "lock", "unlock"]);
    expect(state.txEvents).toEqual(["begin", "commit", "release"]);
  });

  test("path-changing update: ownership check under the lock, then locked read and update in one transaction", async () => {
    as(U.globexAdmin);
    expect((await call("PUT", "/apis/3", { basePath: "/globex/billing2" })).status).toBe(200);
    // The ownership check runs before the transaction (a plain read inside it
    // would fix the snapshot before the locking statements: ER_CHECKREAD).
    expect(state.txSql.map((s) => s.replace(/\s+/g, " ").split(" ").slice(0, 2).join(" "))).toEqual([
      "SELECT organization_id,", // FOR UPDATE, first in the transaction
      "UPDATE api_definitions"
    ]);
    expect(state.writes).toEqual(["UPDATE api_definitions SET base_path = ?, updated_UTC = ? WHERE id = ?"]);
  });

  test("a database error inside the lock still unlocks and releases", async () => {
    as(U.acmeAdmin);
    // Same org, so no ownership conflict; the fake INSERT throws ER_DUP_ENTRY.
    expect((await create("/acme/orders", ACME)).status).toBe(409);
    expect(state.lockEvents).toEqual(["lock", "unlock", "release"]);
  });

  test("lock timeout: 503, no write, connection released", async () => {
    state.lockBusy = true;
    as(U.acmeAdmin);
    const res = await create("/acme/new", ACME);
    expect(res.status).toBe(503);
    expect(state.writes).toEqual([]);
    expect(state.lockEvents).toEqual(["lock-timeout", "release"]);
  });
});

// ── role limits for org_admins ────────────────────────────────────────────────
describe("org_admins hand out the plain user role only", () => {
  const newUser = (roleId: number) =>
    call("POST", "/users", { username: `new-${roleId}`, password: "a-long-enough-password", organizationId: ACME, roleId });

  test("create: org_admin or global_admin role → 403, user role → 201", async () => {
    as(U.acmeAdmin);
    expect((await newUser(2)).status).toBe(403);
    expect((await newUser(1)).status).toBe(403);
    expect(state.writes).toEqual([]);
    expect((await newUser(3)).status).toBe(201);
  });

  test("update: promoting a plain user to org_admin → 403", async () => {
    as(U.acmeAdmin);
    expect((await call("PUT", `/users/${U.acmeUser.id}`, { roleId: 2 })).status).toBe(403);
    expect(state.writes).toEqual([]);
  });

  test("roleId 0, negative or fractional is rejected by validation, not skipped", async () => {
    as(U.acmeAdmin);
    for (const roleId of [0, -1, 1.5]) {
      expect((await call("PUT", `/users/${U.acmeUser.id}`, { roleId })).status).toBe(422);
      expect((await newUser(roleId)).status).toBe(422);
    }
    expect(state.writes).toEqual([]);
  });

  test("unknown role id → 400", async () => {
    as(U.globalAdmin);
    expect((await call("PUT", `/users/${U.acmeUser.id}`, { roleId: 99 })).status).toBe(400);
  });

  test("an org_admin may resubmit their own unchanged role", async () => {
    as(U.acmeAdmin);
    expect((await call("PUT", `/users/${U.acmeAdmin.id}`, { roleId: 2 })).status).toBe(200);
  });

  test("a global admin may still create org admins", async () => {
    as(U.globalAdmin);
    expect((await newUser(2)).status).toBe(201);
  });
});

// ── sessions list ─────────────────────────────────────────────────────────────
describe("sessions list for org_admins", () => {
  test("hides global admins' and peer org admins' sessions", async () => {
    as(U.acmeAdmin);
    const res = await call("GET", "/sessions");
    expect(res.status).toBe(200);
    expect(res.body.items.map((i: { id: number }) => i.id).sort()).toEqual([12, 13]);
  });

  test("a global admin sees every session", async () => {
    as(U.globalAdmin);
    const res = await call("GET", "/sessions");
    expect(res.body.items.map((i: { id: number }) => i.id).sort()).toEqual([10, 11, 12, 13, 14]);
  });
});

// ── duplicate keys reported through drizzle-orm's DrizzleQueryError ───────────
describe("duplicate entries wrapped in DrizzleQueryError answer 409", () => {
  test("POST /users with a taken username", async () => {
    wrapDuplicateInserts = true;
    as(U.globalAdmin);
    const res = await call("POST", "/users", { username: "taken", password: "a-long-enough-password", organizationId: ACME, roleId: 3 });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("CONFLICT");
  });

  test("POST /orgs with a taken name", async () => {
    wrapDuplicateInserts = true;
    as(U.globalAdmin);
    const res = await call("POST", "/orgs", { name: "Acme" });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("CONFLICT");
  });
});
