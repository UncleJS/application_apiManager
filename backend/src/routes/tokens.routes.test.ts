// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
/**
 * Gateway API token routes (routes/tokens.ts) against an in-memory fake of the
 * database. The fake answers only the SQL the routes send and throws on
 * anything else. The caller is injected with a derive in place of the session
 * middleware.
 */
import { beforeEach, describe, expect, mock, test } from "bun:test";
import { Elysia } from "elysia";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import type { SQL } from "drizzle-orm";
import { DateTime } from "luxon";
import type { AuthUser } from "../middleware/authenticate";
import { gatewayTokenHashMatches } from "../gatewayTokens";

type UserRow = { id: number; username: string; organization_id: number; role: string; status?: string };
type ApiRow = { id: number; name: string; base_path: string; organization_id: number; is_public: number; is_enabled: number };
type TokenRow = {
  id: number;
  user_id: number;
  organization_id: number;
  name: string;
  token_prefix: string;
  token_hash: string;
  created_UTC: string;
  expires_UTC: string;
  last_used_UTC: string | null;
  revoked_UTC: string | null;
  revoked_by_user_id: number | null;
};

const ACME = 2;
const GLOBEX = 3;
const ORG_NAMES: Record<number, string> = { 1: "Global", [ACME]: "Acme", [GLOBEX]: "Globex" };
const U = {
  globalAdmin: { id: 1, username: "root", organization_id: 1, role: "global_admin" },
  acmeAdmin: { id: 2, username: "acme-admin", organization_id: ACME, role: "org_admin" },
  acmeUser: { id: 3, username: "acme-user", organization_id: ACME, role: "user" },
  acmeUser2: { id: 4, username: "acme-user2", organization_id: ACME, role: "user" },
  globexUser: { id: 5, username: "globex-user", organization_id: GLOBEX, role: "user" },
  acmeAdmin2: { id: 6, username: "acme-admin2", organization_id: ACME, role: "org_admin" },
  globexAdmin: { id: 7, username: "globex-admin", organization_id: GLOBEX, role: "org_admin" }
} satisfies Record<string, UserRow>;

const sqlNow = () => DateTime.utc().toFormat("yyyy-MM-dd HH:mm:ss");

type State = {
  users: UserRow[];
  apis: ApiRow[];
  perms: { user_id: number; api_id: number }[];
  tokens: TokenRow[];
  scopes: { token_id: number; api_id: number }[];
  audits: { params: unknown[] }[];
  tx: string[];
  failScopeInsert: boolean;
  archivedOrgs: number[];
  txSql: string[];
  /** Session id → user id; every user's session is 1000 + user id. */
  sessionUser: Record<number, number>;
  revokedSessions: number[];
  /** The next statement starting with this text fails once with a deadlock. */
  deadlockSql: string | null;
  /** Runs once just before the revoke's FOR UPDATE read (a change that commits meanwhile). */
  beforeTokenLock: (() => void) | null;
};
let state: State;

function resetState() {
  state = {
    users: Object.values(U).map((u) => ({ ...u })),
    apis: [
      { id: 1, name: "orders", base_path: "/acme/orders", organization_id: ACME, is_public: 0, is_enabled: 1 },
      { id: 2, name: "public", base_path: "/acme/public", organization_id: ACME, is_public: 1, is_enabled: 1 },
      { id: 3, name: "billing", base_path: "/globex/billing", organization_id: GLOBEX, is_public: 1, is_enabled: 1 },
      { id: 4, name: "legacy", base_path: "/acme/legacy", organization_id: ACME, is_public: 1, is_enabled: 0 },
      { id: 5, name: "secret", base_path: "/acme/secret", organization_id: ACME, is_public: 0, is_enabled: 1 }
    ],
    perms: [{ user_id: U.acmeUser.id, api_id: 1 }],
    tokens: [],
    scopes: [],
    audits: [],
    tx: [],
    failScopeInsert: false,
    archivedOrgs: [],
    txSql: [],
    sessionUser: Object.fromEntries(Object.values(U).map((u) => [1000 + u.id, u.id])),
    revokedSessions: [],
    deadlockSql: null,
    beforeTokenLock: null
  };
}
resetState();

const userById = (id: unknown) => state.users.find((u) => u.id === Number(id));
const apiById = (id: unknown) => state.apis.find((a) => a.id === Number(id));

function tokenListRow(t: TokenRow) {
  const u = userById(t.user_id)!;
  return {
    id: t.id,
    name: t.name,
    token_prefix: t.token_prefix,
    user_id: t.user_id,
    username: u.username,
    organization_id: t.organization_id,
    organization_name: ORG_NAMES[t.organization_id],
    created_at_utc: t.created_UTC,
    expires_at_utc: t.expires_UTC,
    last_used_at_utc: t.last_used_UTC,
    revoked_at_utc: t.revoked_UTC
  };
}

const TOKEN_SELECT = /^SELECT t\.id, t\.name, t\.token_prefix, t\.user_id, u\.username, t\.organization_id, o\.name AS organization_name, t\.created_UTC AS created_at_utc, t\.expires_UTC AS expires_at_utc, t\.last_used_UTC AS last_used_at_utc, t\.revoked_UTC AS revoked_at_utc FROM gateway_tokens t JOIN users u ON t\.user_id = u\.id JOIN organizations o ON t\.organization_id = o\.id JOIN roles r ON u\.role_id = r\.id WHERE (.+) ORDER BY t\.created_UTC DESC, t\.id DESC LIMIT \?$/;

function run(s: string, params: unknown[]): unknown {
  let m: RegExpExecArray | null;
  if ((m = TOKEN_SELECT.exec(s))) {
    const where = m[1];
    const p = [...params];
    const limit = Number(p.pop());
    const filters: ((t: TokenRow) => boolean)[] = [];
    for (const cond of where.split(" AND ")) {
      if (cond === "1=1") continue;
      if (cond === "u.organization_id = ?") { const v = Number(p.shift()); filters.push((t) => userById(t.user_id)!.organization_id === v); continue; }
      if (cond === "(r.name = 'user' OR t.user_id = ?)") { const v = Number(p.shift()); filters.push((t) => userById(t.user_id)!.role === "user" || t.user_id === v); continue; }
      if (cond === "t.organization_id = ?") { const v = Number(p.shift()); filters.push((t) => t.organization_id === v); continue; }
      if (cond === "t.user_id = ?") { const v = Number(p.shift()); filters.push((t) => t.user_id === v); continue; }
      throw new Error(`fake db: unexpected condition: ${cond}`);
    }
    return state.tokens.filter((t) => filters.every((f) => f(t))).reverse().slice(0, limit).map(tokenListRow);
  }
  if ((m = /^SELECT ta\.token_id, a\.id, a\.name, a\.base_path FROM gateway_token_apis ta JOIN api_definitions a ON ta\.api_id = a\.id WHERE ta\.token_id IN \(([?, ]+)\) ORDER BY a\.name ASC$/.exec(s))) {
    const ids = params.map(Number);
    return state.scopes
      .filter((sc) => ids.includes(sc.token_id))
      .map((sc) => ({ token_id: sc.token_id, ...pick(apiById(sc.api_id)!) }));
  }
  if ((m = /^SELECT a\.id, a\.name, a\.base_path, a\.organization_id, o\.name AS organization_name, a\.is_public, a\.is_enabled, \(p\.id IS NOT NULL\) AS assigned FROM api_definitions a JOIN organizations o ON a\.organization_id = o\.id LEFT JOIN user_api_permissions p ON p\.api_id = a\.id AND p\.user_id = \? WHERE a\.is_enabled = 1( AND a\.organization_id = \?)? ORDER BY a\.name ASC$/.exec(s))) {
    const userId = Number(params[0]);
    const org = m[1] ? Number(params[1]) : null;
    return state.apis
      .filter((a) => a.is_enabled === 1 && (org === null || a.organization_id === org))
      .map((a) => ({
        ...a,
        organization_name: ORG_NAMES[a.organization_id],
        assigned: state.perms.some((p) => p.user_id === userId && p.api_id === a.id) ? 1 : 0
      }));
  }
  // Status ids: 1 active, 2 archived (users and organizations alike).
  if (s === "SELECT organization_id, status_id, password_hash FROM users WHERE id = ? FOR UPDATE") {
    const u = userById(params[0]);
    return u ? [{ organization_id: u.organization_id, status_id: u.status === "archived" ? 2 : 1 }] : [];
  }
  if (s === "SELECT id FROM user_statuses WHERE name = 'active'" || s === "SELECT id FROM organization_statuses WHERE name = 'active'") {
    return [{ id: 1 }];
  }
  if (s === "SELECT id FROM sessions WHERE id = ? AND user_id = ? AND revoked_UTC IS NULL AND expires_UTC > ? LOCK IN SHARE MODE") {
    const id = Number(params[0]);
    return state.revokedSessions.includes(id) || state.sessionUser[id] !== Number(params[1]) ? [] : [{ id }];
  }
  if (s === "SELECT status_id FROM organizations WHERE id = ? LOCK IN SHARE MODE") {
    const id = Number(params[0]);
    return ORG_NAMES[id] ? [{ status_id: state.archivedOrgs.includes(id) ? 2 : 1 }] : [];
  }
  if (s === "SELECT COUNT(*) AS n FROM gateway_tokens WHERE user_id = ? AND revoked_UTC IS NULL AND expires_UTC > ?") {
    return [{ n: state.tokens.filter((t) => t.user_id === Number(params[0]) && !t.revoked_UTC && t.expires_UTC > String(params[1])).length }];
  }
  if (s === "INSERT INTO gateway_tokens (user_id, organization_id, name, token_prefix, token_hash, created_UTC, expires_UTC) VALUES (?, ?, ?, ?, ?, ?, ?)") {
    const id = state.tokens.length + 100;
    const [user_id, organization_id, name, token_prefix, token_hash, created_UTC, expires_UTC] = params;
    state.tokens.push({
      id, user_id: Number(user_id), organization_id: Number(organization_id), name: String(name), token_prefix: String(token_prefix),
      token_hash: String(token_hash), created_UTC: String(created_UTC), expires_UTC: String(expires_UTC),
      last_used_UTC: null, revoked_UTC: null, revoked_by_user_id: null
    });
    return { insertId: id, affectedRows: 1 };
  }
  if (/^INSERT INTO gateway_token_apis \(token_id, api_id\) VALUES \(\?, \?\)(, \(\?, \?\))*$/.test(s)) {
    if (state.failScopeInsert) throw new Error("scope insert failed");
    for (let i = 0; i < params.length; i += 2) state.scopes.push({ token_id: Number(params[i]), api_id: Number(params[i + 1]) });
    return { affectedRows: params.length / 2 };
  }
  if (s === "SELECT u.id, u.organization_id, r.name AS role, t.token_prefix, t.revoked_UTC AS revoked_at_utc FROM gateway_tokens t JOIN users u ON t.user_id = u.id JOIN roles r ON u.role_id = r.id WHERE t.id = ?") {
    const t = state.tokens.find((x) => x.id === Number(params[0]));
    if (!t) return [];
    const u = userById(t.user_id)!;
    return [{ id: u.id, organization_id: u.organization_id, role: u.role, token_prefix: t.token_prefix, revoked_at_utc: t.revoked_UTC }];
  }
  if (s === "SELECT revoked_UTC, revoked_by_user_id FROM gateway_tokens WHERE id = ? FOR UPDATE") {
    state.beforeTokenLock?.();
    state.beforeTokenLock = null;
    const t = state.tokens.find((x) => x.id === Number(params[0]));
    return t ? [{ revoked_UTC: t.revoked_UTC, revoked_by_user_id: t.revoked_by_user_id }] : [];
  }
  if (s === "UPDATE gateway_tokens SET revoked_UTC = ?, revoked_by_user_id = ? WHERE id = ? AND revoked_UTC IS NULL") {
    const t = state.tokens.find((x) => x.id === Number(params[2]) && !x.revoked_UTC);
    if (t) { t.revoked_UTC = String(params[0]); t.revoked_by_user_id = Number(params[1]); }
    return { affectedRows: t ? 1 : 0 };
  }
  if (/^SELECT id FROM (audit_actions|audit_entities) WHERE /.test(s)) return [{ id: 1 }];
  if (s.startsWith("INSERT INTO audit_logs ")) { state.audits.push({ params }); return { affectedRows: 1 }; }
  throw new Error(`fake db: unexpected SQL: ${s}`);
}

/** target_id and changes of an audit row (params as logAudit binds them). */
function auditRow(i: number) {
  const p = state.audits[i].params;
  return { targetId: p[4], metadata: JSON.parse(String(p[5])), changes: JSON.parse(String(p[6])) };
}

function pick(a: ApiRow) {
  return { id: a.id, name: a.name, base_path: a.base_path };
}

const dialect = new MySqlDialect();
const execute = async (sqlText: string, params: unknown[] = []) => [run(sqlText, params), []];
const fakePool = {
  execute,
  query: execute,
  getConnection: async () => {
    // Writes inside a transaction are kept aside until commit.
    let snapshot: { tokens: TokenRow[]; scopes: State["scopes"] } | null = null;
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
        snapshot = { tokens: state.tokens.map((t) => ({ ...t })), scopes: [...state.scopes] };
      },
      commit: async () => { state.tx.push("commit"); snapshot = null; },
      rollback: async () => {
        state.tx.push("rollback");
        if (snapshot) { state.tokens = snapshot.tokens; state.scopes = snapshot.scopes; }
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

const { tokensPlugin } = await import("./tokens");

let caller: AuthUser | null = null;
const app = new Elysia()
  .derive({ as: "global" }, () => ({
    authUser: caller,
    _authError: { code: "AUTH_REQUIRED", message: "Authorization required", details: {} }
  }))
  .use(tokensPlugin);

function as(user: UserRow) {
  caller = { id: user.id, role: user.role, organizationId: user.organization_id, sessionId: 1000 + user.id };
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
  return { status: res.status, body: json, text };
}

const inDays = (days: number) => DateTime.utc().plus({ days }).toISO() ?? "";
const create = (apiIds: number[], extra: Record<string, unknown> = {}) =>
  call("POST", "/tokens", { name: "ci", apiIds, expiresAt: inDays(30), ...extra });

beforeEach(() => {
  resetState();
  caller = null;
});

describe("create", () => {
  test("returns the secret once; only the hash is stored; create is audited without the secret", async () => {
    as(U.acmeUser);
    const errors: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
    let res;
    try {
      res = await create([1, 2]);
    } finally {
      console.error = original;
    }
    expect(res.status).toBe(201);
    const { token, token_prefix, id, expires_at_utc } = res.body;
    expect(token).toMatch(/^amgw_[0-9a-f]{12}_[A-Za-z0-9_-]{43}$/);
    expect(token.startsWith(`${token_prefix}_`)).toBe(true);
    expect(expires_at_utc).toMatch(/Z$/);
    expect(state.tx).toEqual(["begin", "commit", "release"]);

    const stored = state.tokens.find((t) => t.id === id)!;
    expect(stored.token_hash).not.toContain(token.slice(18));
    expect(gatewayTokenHashMatches(token, stored.token_hash)).toBe(true);
    expect(state.scopes.filter((s) => s.token_id === id).map((s) => s.api_id).sort()).toEqual([1, 2]);

    const audit = JSON.stringify(state.audits);
    expect(state.audits).toHaveLength(1);
    expect(audit).toContain(token_prefix);
    expect(audit).not.toContain(token.slice(18));
    expect(errors.join("\n")).not.toContain(token.slice(18));

    // Neither list ever shows the secret or the hash.
    const mine = await call("GET", "/tokens/mine");
    expect(mine.status).toBe(200);
    expect(mine.text).not.toContain(token.slice(18));
    expect(mine.text).not.toContain(stored.token_hash);
    expect(mine.body.items[0]).toMatchObject({ id, token_prefix, state: "active", user_id: U.acmeUser.id });
    expect(mine.body.items[0].apis.map((a: { id: number }) => a.id).sort()).toEqual([1, 2]);
    expect(mine.body.items[0].expires_at_utc).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/);
    expect(mine.body.max_ttl_days).toBeGreaterThan(0);
    expect(mine.body.items[0].token).toBeUndefined();
    expect(mine.body.items[0].token_hash).toBeUndefined();

    as(U.acmeAdmin);
    const all = await call("GET", "/tokens");
    expect(all.status).toBe(200);
    expect(all.text).not.toContain(token.slice(18));
    expect(all.text).not.toContain(stored.token_hash);
  });

  test("an API the owner cannot reach is refused, and nothing is written", async () => {
    as(U.acmeUser);
    // 5: same org, private, unassigned. 3: another org. 4: disabled.
    for (const ids of [[1, 5], [3], [4], [999]]) {
      const res = await create(ids);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe("FORBIDDEN");
    }
    expect(state.tokens).toEqual([]);
    expect(state.audits).toEqual([]);
  });

  test("the scope list shows what the caller can reach", async () => {
    as(U.acmeUser);
    expect((await call("GET", "/tokens/scopes")).body.items.map((a: { id: number }) => a.id).sort()).toEqual([1, 2]);
    as(U.acmeAdmin);
    expect((await call("GET", "/tokens/scopes")).body.items.map((a: { id: number }) => a.id).sort()).toEqual([2]);
    as(U.globalAdmin);
    expect((await call("GET", "/tokens/scopes")).body.items.map((a: { id: number }) => a.id).sort()).toEqual([1, 2, 3, 5]);
  });

  test("expiry must be in the future, within the maximum, and carry a zone", async () => {
    as(U.acmeUser);
    for (const expiresAt of [inDays(-1), inDays(3651), "2030-01-01T00:00:00", "soon"]) {
      expect((await create([1], { expiresAt })).status).toBe(400);
    }
    expect(state.tokens).toEqual([]);
  });

  test("the request body is validated", async () => {
    as(U.acmeUser);
    expect((await create([])).status).toBe(422);
    expect((await create([1], { name: "" })).status).toBe(422);
    expect((await create([1], { name: "x".repeat(101) })).status).toBe(422);
    expect((await create([1], { name: "   " })).status).toBe(400);
  });

  test("a failed scope insert rolls the token back", async () => {
    as(U.acmeUser);
    state.failScopeInsert = true;
    const original = console.error;
    console.error = () => {};
    try {
      const res = await create([1]);
      expect(res.status).toBe(500);
    } finally {
      console.error = original;
    }
    expect(state.tx).toEqual(["begin", "rollback", "release"]);
    expect(state.tokens).toEqual([]);
  });

  test("at most 50 active tokens per user", async () => {
    as(U.acmeUser);
    for (let i = 0; i < 50; i += 1) {
      state.tokens.push({
        id: 1000 + i, user_id: U.acmeUser.id, organization_id: ACME, name: `t${i}`, token_prefix: `amgw_${String(i).padStart(12, "0")}`,
        token_hash: "0".repeat(64), created_UTC: sqlNow(), expires_UTC: "2099-01-01 00:00:00", last_used_UTC: null, revoked_UTC: null, revoked_by_user_id: null
      });
    }
    const res = await create([1]);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("TOKEN_LIMIT");
    expect(state.tx).toEqual(["begin", "rollback", "release"]);
  });

  test("the limit is counted inside the transaction, after locking the owner row", async () => {
    as(U.acmeUser);
    expect((await create([1])).status).toBe(201);
    const at = (prefix: string) => state.txSql.findIndex((s) => s.startsWith(prefix));
    const lock = at("SELECT organization_id, status_id, password_hash FROM users WHERE id = ? FOR UPDATE");
    const session = at("SELECT id FROM sessions WHERE id = ?");
    const count = at("SELECT COUNT(*) AS n FROM gateway_tokens");
    const insert = at("INSERT INTO gateway_tokens");
    expect(lock).toBe(0);
    expect(session).toBeGreaterThan(lock);
    expect(count).toBeGreaterThan(session);
    expect(insert).toBeGreaterThan(count);
  });

  test("only users rows are locked: no lookup-table join under FOR UPDATE", async () => {
    as(U.acmeUser);
    expect((await create([1])).status).toBe(201);
    const locking = state.txSql.filter((s) => /FOR UPDATE|LOCK IN SHARE MODE/.test(s));
    expect(locking).toEqual([
      "SELECT organization_id, status_id, password_hash FROM users WHERE id = ? FOR UPDATE",
      "SELECT id FROM sessions WHERE id = ? AND user_id = ? AND revoked_UTC IS NULL AND expires_UTC > ? LOCK IN SHARE MODE",
      "SELECT status_id FROM organizations WHERE id = ? LOCK IN SHARE MODE"
    ]);
    expect(locking.some((s) => /JOIN|_statuses/.test(s))).toBe(false);
  });

  test("no plain read comes before a locking read in the transaction (it would fix the snapshot early)", async () => {
    as(U.acmeUser);
    expect((await create([1])).status).toBe(201);
    const reads = state.txSql.filter((s) => s.startsWith("SELECT"));
    const lastLocking = reads.map((s) => /FOR UPDATE|LOCK IN SHARE MODE/.test(s)).lastIndexOf(true);
    const firstPlain = reads.findIndex((s) => !/FOR UPDATE|LOCK IN SHARE MODE/.test(s));
    expect(firstPlain).toBeGreaterThan(lastLocking);
    // The status lookups are read before the transaction starts.
    expect(state.txSql.some((s) => s.includes("_statuses"))).toBe(false);
  });

  test("a deadlock re-runs the create once: 201, one token, one audit", async () => {
    as(U.acmeUser);
    state.deadlockSql = "INSERT INTO gateway_tokens";
    const res = await create([1]);
    expect(res.status).toBe(201);
    expect(state.tx).toEqual(["begin", "rollback", "release", "begin", "commit", "release"]);
    expect(state.tokens).toHaveLength(1);
    expect(state.audits).toHaveLength(1);
  });

  test("a session revoked by a password reset while the request was in flight gets no token", async () => {
    as(U.acmeUser);
    // authenticate() passed; the reset (users lock, update, revoke sessions
    // and tokens, one commit) finished before this create got the lock.
    state.revokedSessions.push(1000 + U.acmeUser.id);
    const res = await create([1]);
    expect(res.status).toBe(401);
    expect(res.body.code).toBe("SESSION_EXPIRED");
    expect(state.tokens).toEqual([]);
    expect(state.audits).toEqual([]);
    expect(state.tx).toEqual(["begin", "rollback", "release"]);
  });

  test("an owner archived, moved or in an archived org while creating gets no token", async () => {
    as(U.acmeUser);
    // The caller was authenticated before; the change commits before the lock.
    userById(U.acmeUser.id)!.status = "archived";
    let res = await create([1]);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("USER_ARCHIVED");

    userById(U.acmeUser.id)!.status = "active";
    userById(U.acmeUser.id)!.organization_id = GLOBEX;
    res = await create([1]);
    expect(res.status).toBe(401);
    userById(U.acmeUser.id)!.organization_id = ACME;

    state.archivedOrgs.push(ACME);
    res = await create([1]);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("ORG_ARCHIVED");

    expect(state.tokens).toEqual([]);
    expect(state.audits).toEqual([]);
    expect(state.tx.filter((x) => x === "commit")).toEqual([]);
  });

  test("ttlDays is turned into an expiry on the server clock", async () => {
    as(U.acmeUser);
    const before = DateTime.utc();
    const res = await call("POST", "/tokens", { name: "ci", apiIds: [1], ttlDays: 30 });
    expect(res.status).toBe(201);
    const expires = DateTime.fromISO(res.body.expires_at_utc, { zone: "utc" });
    const days = expires.diff(before, "days").days;
    expect(days).toBeGreaterThan(29.99);
    expect(days).toBeLessThan(30.01);
    // Above the configured maximum (90), zero, or both / neither field.
    expect((await call("POST", "/tokens", { name: "ci", apiIds: [1], ttlDays: 91 })).status).toBe(400);
    expect((await call("POST", "/tokens", { name: "ci", apiIds: [1], ttlDays: 0 })).status).toBe(422);
    expect((await call("POST", "/tokens", { name: "ci", apiIds: [1], ttlDays: 7, expiresAt: inDays(7) })).status).toBe(400);
    expect((await call("POST", "/tokens", { name: "ci", apiIds: [1] })).status).toBe(400);
  });

  test("an expiresAt a few minutes past the maximum (fast client clock) is clamped, not refused", async () => {
    as(U.acmeUser);
    const fast = DateTime.utc().plus({ days: 90, minutes: 3 }).toISO() ?? "";
    const res = await create([1], { expiresAt: fast });
    expect(res.status).toBe(201);
    const expires = DateTime.fromISO(res.body.expires_at_utc, { zone: "utc" });
    expect(expires <= DateTime.utc().plus({ days: 90 })).toBe(true);
    expect((await create([1], { expiresAt: DateTime.utc().plus({ days: 90, minutes: 30 }).toISO() ?? "" })).status).toBe(400);
  });

  test("needs a signed-in caller", async () => {
    expect((await create([1])).status).toBe(401);
    expect((await call("GET", "/tokens/mine")).status).toBe(401);
  });
});

describe("revoke and lists by role", () => {
  async function tokenOf(user: UserRow, apiIds: number[]) {
    as(user);
    const res = await create(apiIds);
    expect(res.status).toBe(201);
    return res.body.id as number;
  }

  test("the owner revokes their own token; it is audited and idempotent", async () => {
    const id = await tokenOf(U.acmeUser, [1]);
    as(U.acmeUser);
    expect((await call("POST", `/tokens/${id}/revoke`)).status).toBe(200);
    const row = state.tokens.find((t) => t.id === id)!;
    expect(row.revoked_UTC).toBeTruthy();
    expect(row.revoked_by_user_id).toBe(U.acmeUser.id);
    expect(state.audits).toHaveLength(2);
    expect((await call("POST", `/tokens/${id}/revoke`)).status).toBe(200);
    expect(state.audits).toHaveLength(2);
    expect((await call("GET", "/tokens/mine")).body.items[0].state).toBe("revoked");
  });

  test("a plain user cannot see or revoke someone else's token (404)", async () => {
    const id = await tokenOf(U.acmeUser, [1]);
    as(U.acmeUser2);
    expect((await call("POST", `/tokens/${id}/revoke`)).status).toBe(404);
    expect((await call("GET", "/tokens/mine")).body.items).toEqual([]);
    expect((await call("GET", "/tokens")).status).toBe(403);
    expect(state.tokens[0].revoked_UTC).toBeNull();
  });

  test("an org admin manages plain users of their org, not other admins or other orgs", async () => {
    const userToken = await tokenOf(U.acmeUser, [1]);
    const adminToken = await tokenOf(U.acmeAdmin2, [2]);
    const globexToken = await tokenOf(U.globexUser, [3]);
    const ownToken = await tokenOf(U.acmeAdmin, [2]);

    as(U.acmeAdmin);
    const list = await call("GET", "/tokens");
    expect(list.body.items.map((t: { id: number }) => t.id).sort()).toEqual([userToken, ownToken].sort());

    expect((await call("POST", `/tokens/${adminToken}/revoke`)).status).toBe(403);
    expect((await call("POST", `/tokens/${globexToken}/revoke`)).status).toBe(403);
    expect((await call("POST", `/tokens/${userToken}/revoke`)).status).toBe(200);
    expect((await call("POST", `/tokens/${ownToken}/revoke`)).status).toBe(200);
    expect(state.tokens.filter((t) => t.revoked_UTC).map((t) => t.id).sort()).toEqual([userToken, ownToken].sort());
  });

  test("an org admin's list follows the token's org, not the owner's current org", async () => {
    const acmeToken = await tokenOf(U.acmeUser, [1]);
    // The owner moves to Globex (the move also revokes the token; the row stays).
    userById(U.acmeUser.id)!.organization_id = GLOBEX;
    state.tokens.find((t) => t.id === acmeToken)!.revoked_UTC = sqlNow();

    as(U.globexAdmin);
    const globexList = await call("GET", "/tokens");
    expect(globexList.status).toBe(200);
    expect(globexList.body.items).toEqual([]);
    expect(globexList.text).not.toContain("orders");

    as(U.acmeAdmin);
    expect((await call("GET", "/tokens")).body.items.map((t: { id: number }) => t.id)).toEqual([acmeToken]);
  });

  test("a global admin lists and revokes any token, and can filter", async () => {
    const acme = await tokenOf(U.acmeUser, [1]);
    const globex = await tokenOf(U.globexUser, [3]);
    as(U.globalAdmin);
    expect((await call("GET", "/tokens")).body.items).toHaveLength(2);
    expect((await call("GET", `/tokens?orgId=${GLOBEX}`)).body.items.map((t: { id: number }) => t.id)).toEqual([globex]);
    expect((await call("GET", `/tokens?userId=${U.acmeUser.id}`)).body.items.map((t: { id: number }) => t.id)).toEqual([acme]);
    expect((await call("POST", `/tokens/${globex}/revoke`)).status).toBe(200);
    expect(state.tokens.find((t) => t.id === globex)!.revoked_by_user_id).toBe(U.globalAdmin.id);
  });

  test("an unknown or malformed id", async () => {
    as(U.globalAdmin);
    expect((await call("POST", "/tokens/12345/revoke")).status).toBe(404);
    expect((await call("POST", "/tokens/abc/revoke")).status).toBe(400);
  });
});

describe("audit changes", () => {
  test("create records name, prefix, expiry and scopes: before null, never the secret or hash", async () => {
    as(U.acmeUser);
    const res = await create([2, 1]);
    expect(res.status).toBe(201);
    const stored = state.tokens.find((t) => t.id === res.body.id)!;
    const audit = auditRow(0);
    expect(audit.targetId).toBe(res.body.id);
    expect(audit.changes).toEqual({
      name: { before: null, after: "ci" },
      tokenPrefix: { before: null, after: res.body.token_prefix },
      expiresUtc: { before: null, after: stored.expires_UTC.replace(" ", "T") + ".000Z" },
      apiIds: { before: null, after: [1, 2] }
    });
    expect(audit.changes.expiresUtc.after).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    const json = JSON.stringify(state.audits);
    expect(json).not.toContain(res.body.token.slice(18));
    expect(json).not.toContain(stored.token_hash);
  });

  test("revoke records revokedUtc and revokedByUserId, read under the token row lock", async () => {
    as(U.acmeUser);
    const id = (await create([1])).body.id as number;
    as(U.acmeAdmin);
    state.txSql = [];
    state.tx = [];
    expect((await call("POST", `/tokens/${id}/revoke`)).status).toBe(200);
    const row = state.tokens.find((t) => t.id === id)!;
    const audit = auditRow(1);
    expect(audit.targetId).toBe(id);
    expect(audit.changes).toEqual({
      revokedUtc: { before: null, after: row.revoked_UTC!.replace(" ", "T") + ".000Z" },
      revokedByUserId: { before: null, after: U.acmeAdmin.id }
    });
    expect(audit.metadata).toMatchObject({ tokenId: id, tokenUserId: U.acmeUser.id });
    // One transaction: the row lock first, then the update.
    expect(state.tx).toEqual(["begin", "commit", "release"]);
    expect(state.txSql).toEqual([
      "SELECT revoked_UTC, revoked_by_user_id FROM gateway_tokens WHERE id = ? FOR UPDATE",
      "UPDATE gateway_tokens SET revoked_UTC = ?, revoked_by_user_id = ? WHERE id = ? AND revoked_UTC IS NULL"
    ]);
  });

  test("a token revoked meanwhile (after the pre-check, before the lock) is not audited again", async () => {
    as(U.acmeUser);
    const id = (await create([1])).body.id as number;
    // The pre-check reads it as open; another revoke commits before our lock.
    const original = state.tokens.find((t) => t.id === id)!;
    state.beforeTokenLock = () => { original.revoked_UTC = sqlNow(); original.revoked_by_user_id = U.globalAdmin.id; };
    expect((await call("POST", `/tokens/${id}/revoke`)).status).toBe(200);
    expect(original.revoked_by_user_id).toBe(U.globalAdmin.id);
    expect(state.audits).toHaveLength(1);
  });

  test("a deadlock re-runs the revoke once: one audit, after the commit", async () => {
    as(U.acmeUser);
    const id = (await create([1])).body.id as number;
    state.tx = [];
    state.deadlockSql = "UPDATE gateway_tokens SET revoked_UTC";
    expect((await call("POST", `/tokens/${id}/revoke`)).status).toBe(200);
    expect(state.tx).toEqual(["begin", "rollback", "release", "begin", "commit", "release"]);
    expect(state.audits).toHaveLength(2);
    expect(auditRow(1).changes.revokedByUserId).toEqual({ before: null, after: U.acmeUser.id });
  });
});
