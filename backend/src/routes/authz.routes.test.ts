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
import type { SQL } from "drizzle-orm";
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
  created_at_utc: string;
  updated_at_utc: string;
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
    is_public: 0, is_enabled, always_on: 0, created_at_utc: TS, updated_at_utc: TS
  };
}

type State = {
  users: UserRow[];
  apis: ApiRow[];
  sessions: { id: number; user_id: number }[];
  windows: { id: number; subject_type: "user" | "api"; subject_id: number }[];
  logs: LogRow[];
  writes: string[];
};
let state: State;

function resetState() {
  state = {
    users: Object.values(U).map((u) => ({ ...u })),
    apis: [
      api(1, ACME, "/acme/orders"),
      api(2, ACME, "/acme/my_api"),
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
    writes: []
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
    return [{ name: ROLE_IDS[Number(params[0])] }];
  }
  if (s === "SELECT id, organization_id, base_path FROM api_definitions WHERE organization_id <> ?") {
    return state.apis.filter((a) => a.organization_id !== Number(params[0])).map(({ id, organization_id, base_path }) => ({ id, organization_id, base_path }));
  }
  if (s === "SELECT organization_id FROM api_definitions WHERE id = ?") {
    const a = apiById(params[0]);
    return a ? [{ organization_id: a.organization_id }] : [];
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
    state.apis.push({
      id: 100 + state.apis.length, organization_id: Number(organization_id), name: String(name),
      base_path: String(base_path), target_url: String(target_url), is_public: Number(is_public),
      is_enabled: Number(is_enabled), always_on: Number(always_on), created_at_utc: TS, updated_at_utc: TS
    });
    state.writes.push(s);
    return { affectedRows: 1 };
  }
  if (s === "SELECT id FROM api_definitions WHERE organization_id = ? AND base_path = ?") {
    return state.apis.filter((a) => a.organization_id === Number(params[0]) && a.base_path === params[1]).map((a) => ({ id: a.id }));
  }
  if ((m = /^SELECT (?:DISTINCT )?(.+?) FROM api_definitions a JOIN organizations o ON a\.organization_id = o\.id/.exec(s))) {
    const selectList = m[1];
    return state.apis.map((a) => projectApi(selectList, a));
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
  if ((m = /FROM access_logs l JOIN (organizations o|users u) .*WHERE l\.created_at_utc BETWEEN \? AND \? AND \(\? = 'global_admin' OR (?:l|u)\.organization_id = \?\) AND \(\? IS NULL OR l\.user_id = \?\)/.exec(s))) {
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
const fakePool = {
  execute: async (sqlText: string, params: unknown[] = []) => [run(sqlText, params), []],
  query: async (sqlText: string, params: unknown[] = []) => [run(sqlText, params), []]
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
const { apisPlugin } = await import("./apis");
const { reportsPlugin } = await import("./reports");
const { permissionsPlugin } = await import("./permissions");
const { windowsPlugin } = await import("./windows");
const { getMatchingApi } = await import("../access");

// ── app under test ────────────────────────────────────────────────────────────
let caller: AuthUser | null = null;
const app = new Elysia()
  .derive({ as: "global" }, () => ({
    authUser: caller,
    _authError: { code: "AUTH_REQUIRED", message: "Authorization required", details: {} }
  }))
  .use(usersPlugin)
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
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json };
}

beforeEach(() => {
  resetState();
  caller = null;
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
