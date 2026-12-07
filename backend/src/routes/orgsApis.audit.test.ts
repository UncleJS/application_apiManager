// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
/**
 * Audit before/after values of the org and API routes (routes/orgs.ts,
 * routes/apis.ts), against an in-memory fake of the database. The fake answers
 * only the SQL these routes send, applies UPDATEs to its rows, and records
 * every statement and transaction/lock event in one ordered list, so the tests
 * check both the `changes` stored with each audit row and that "before" is
 * read under a row lock in the same transaction as the write, with the audit
 * written after commit.
 */
import { beforeEach, describe, expect, mock, test } from "bun:test";
import { Elysia } from "elysia";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import type { SQL } from "drizzle-orm";
import type { AuthUser } from "../middleware/authenticate";

type OrgRow = { id: number; name: string; status_id: number };
type ApiRow = {
  id: number;
  organization_id: number;
  name: string;
  base_path: string;
  target_url: string;
  is_public: number;
  is_enabled: number;
  always_on: number;
};

const ACTIVE = 1;
const ARCHIVED = 2;
const STATUSES: Record<number, string> = { [ACTIVE]: "active", [ARCHIVED]: "archived" };
const ACME = 2;
const GLOBEX = 3;

const GLOBAL_ADMIN = { id: 1, role: "global_admin", organizationId: 1 };
const ACME_ADMIN = { id: 2, role: "org_admin", organizationId: ACME };

type State = {
  orgs: OrgRow[];
  users: { id: number; organization_id: number }[];
  apis: ApiRow[];
  audits: unknown[][];
  /** Every statement (normalised SQL) and begin/commit/rollback/lock/unlock/audit event, in order. */
  events: string[];
  /** SQL prefix that throws a deadlock once (then clears). */
  deadlockSql: string | null;
  /** When set, the api_definitions row read under the lock shows this org (moved meanwhile). */
  lockedApiOrg: number | null;
};
let state: State;

function resetState() {
  state = {
    orgs: [
      { id: 1, name: "Global", status_id: ACTIVE },
      { id: ACME, name: "Acme", status_id: ACTIVE },
      { id: GLOBEX, name: "Globex", status_id: ARCHIVED }
    ],
    users: [
      { id: 1, organization_id: 1 },
      { id: 2, organization_id: ACME },
      { id: 3, organization_id: ACME }
    ],
    apis: [
      { id: 1, organization_id: ACME, name: "Orders", base_path: "/acme/orders", target_url: "https://93.184.215.14/orders", is_public: 0, is_enabled: 1, always_on: 0 },
      { id: 2, organization_id: ACME, name: "Legacy", base_path: "/acme/legacy", target_url: "https://93.184.215.14/legacy", is_public: 1, is_enabled: 0, always_on: 0 },
      { id: 3, organization_id: GLOBEX, name: "Billing", base_path: "/globex/billing", target_url: "https://93.184.215.14/billing", is_public: 0, is_enabled: 1, always_on: 1 }
    ],
    audits: [],
    events: [],
    deadlockSql: null,
    lockedApiOrg: null
  };
}
resetState();

const orgById = (id: unknown) => state.orgs.find((o) => o.id === Number(id));
const apiById = (id: unknown) => state.apis.find((a) => a.id === Number(id));

/** Applies "UPDATE <table> SET a = ?, b = ? WHERE id = ?" to a fake row. */
function applyUpdate(row: Record<string, unknown> | undefined, setList: string, params: unknown[]) {
  let i = 0;
  for (const part of setList.split(", ")) {
    const [column, value] = part.split(" = ");
    const next = value === "?" ? params[i++] : Number(value);
    if (row) row[column] = next;
  }
  return { affectedRows: row ? 1 : 0 };
}

function run(rawSql: string, params: unknown[]): unknown {
  const s = rawSql.replace(/\s+/g, " ").trim();
  let m: RegExpExecArray | null;
  if (state.deadlockSql !== null && s.startsWith(state.deadlockSql)) {
    state.deadlockSql = null;
    throw Object.assign(new Error("Deadlock found when trying to get lock"), { code: "ER_LOCK_DEADLOCK", errno: 1213 });
  }
  if (/^SELECT id FROM (audit_actions|audit_entities) WHERE /.test(s)) return [{ id: 1 }];
  if (s.startsWith("INSERT INTO audit_logs ")) {
    state.audits.push(params);
    state.events.push("audit");
    return { affectedRows: 1 };
  }
  state.events.push(s);
  if (s === "SELECT id FROM organization_statuses WHERE name = ?") {
    const id = Object.entries(STATUSES).find(([, name]) => name === params[0])?.[0];
    return id ? [{ id: Number(id) }] : [];
  }
  if (s === "SELECT id, name FROM organization_statuses") {
    return Object.entries(STATUSES).map(([id, name]) => ({ id: Number(id), name }));
  }
  if (s.startsWith("INSERT INTO organizations ")) {
    const [name, status_id] = params;
    if (state.orgs.some((o) => o.name === name)) throw Object.assign(new Error("dup"), { code: "ER_DUP_ENTRY" });
    state.orgs.push({ id: 10 + state.orgs.length, name: String(name), status_id: Number(status_id) });
    return { affectedRows: 1 };
  }
  if (s === "SELECT id FROM organizations WHERE name = ?") {
    const o = state.orgs.find((x) => x.name === params[0]);
    return o ? [{ id: o.id }] : [];
  }
  if (s === "SELECT id FROM users WHERE organization_id = ? ORDER BY id FOR UPDATE") {
    return state.users.filter((u) => u.organization_id === Number(params[0])).map((u) => ({ id: u.id }));
  }
  if (s === "SELECT name, status_id FROM organizations WHERE id = ? FOR UPDATE") {
    const o = orgById(params[0]);
    return o ? [{ name: o.name, status_id: o.status_id }] : [];
  }
  if ((m = /^UPDATE organizations SET (.+) WHERE id = \?$/.exec(s))) {
    return applyUpdate(orgById(params[params.length - 1]), m[1], params);
  }
  if (s.startsWith("UPDATE sessions s JOIN users u ")) return { affectedRows: 0 };
  if (s.startsWith("UPDATE gateway_tokens SET revoked_UTC = ?")) return { affectedRows: 0 };
  if (s === "SELECT GET_LOCK(?, ?) AS acquired") { state.events.pop(); state.events.push("lock"); return [{ acquired: 1 }]; }
  if (s === "SELECT RELEASE_LOCK(?)") { state.events.pop(); state.events.push("unlock"); return [{ released: 1 }]; }
  if (s === "SELECT id, organization_id, base_path FROM api_definitions WHERE organization_id <> ?") {
    return state.apis.filter((a) => a.organization_id !== Number(params[0])).map(({ id, organization_id, base_path }) => ({ id, organization_id, base_path }));
  }
  if (s.startsWith("INSERT INTO api_definitions ")) {
    const [organization_id, name, base_path, target_url, is_public, is_enabled, always_on] = params;
    const id = 100 + state.apis.length;
    state.apis.push({
      id, organization_id: Number(organization_id), name: String(name), base_path: String(base_path),
      target_url: String(target_url), is_public: Number(is_public), is_enabled: Number(is_enabled), always_on: Number(always_on)
    });
    return { affectedRows: 1, insertId: id };
  }
  if (s === "SELECT organization_id, base_path FROM api_definitions WHERE id = ?") {
    const a = apiById(params[0]);
    return a ? [{ organization_id: a.organization_id, base_path: a.base_path }] : [];
  }
  if (s === "SELECT organization_id FROM api_definitions WHERE id = ?") {
    const a = apiById(params[0]);
    return a ? [{ organization_id: a.organization_id }] : [];
  }
  if (s === "SELECT organization_id, name, base_path, target_url, is_public, is_enabled, always_on FROM api_definitions WHERE id = ? FOR UPDATE") {
    const a = apiById(params[0]);
    if (!a) return [];
    return [{
      organization_id: state.lockedApiOrg ?? a.organization_id, name: a.name, base_path: a.base_path,
      target_url: a.target_url, is_public: a.is_public, is_enabled: a.is_enabled, always_on: a.always_on
    }];
  }
  if ((m = /^UPDATE api_definitions SET (.+) WHERE id = \?$/.exec(s))) {
    return applyUpdate(apiById(params[params.length - 1]), m[1], params);
  }
  throw new Error(`fake db: unexpected SQL: ${s}`);
}

const dialect = new MySqlDialect();
const execute = async (sqlText: string, params: unknown[] = []) => [run(sqlText, params), []];
const fakePool = {
  execute,
  query: execute,
  getConnection: async () => {
    // A rollback restores the rows as they were at begin.
    let saved: { orgs: OrgRow[]; apis: ApiRow[] } | null = null;
    return {
      execute,
      beginTransaction: async () => {
        state.events.push("begin");
        saved = { orgs: state.orgs.map((o) => ({ ...o })), apis: state.apis.map((a) => ({ ...a })) };
      },
      commit: async () => { state.events.push("commit"); saved = null; },
      rollback: async () => {
        state.events.push("rollback");
        if (saved) { state.orgs = saved.orgs; state.apis = saved.apis; }
        saved = null;
      },
      release: () => { state.events.push("release"); },
      destroy: () => { state.events.push("destroy"); }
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

const { orgsPlugin } = await import("./orgs");
const { apisPlugin } = await import("./apis");

let caller: AuthUser | null = null;
const app = new Elysia()
  .derive({ as: "global" }, () => ({
    authUser: caller,
    _authError: { code: "AUTH_REQUIRED", message: "Authorization required", details: {} }
  }))
  .use(orgsPlugin)
  .use(apisPlugin);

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

/** organization_id, target_id and parsed changes of an audit row (params as logAudit binds them). */
function audit(i = 0) {
  const p = state.audits[i];
  return { organizationId: p[0], targetId: p[4], changes: JSON.parse(String(p[6])) };
}

/** The events from the transaction's begin on, with statements shortened to their first words. */
function txEvents() {
  return state.events
    .slice(state.events.indexOf("begin"))
    .map((e) => e.split(" ").slice(0, 4).join(" "));
}

beforeEach(() => {
  resetState();
  caller = GLOBAL_ADMIN as AuthUser;
});

describe("org audit changes", () => {
  test("ORG_CREATE: before null, after the created name and status", async () => {
    const res = await call("POST", "/orgs", { name: "Initech" });
    expect(res.status).toBe(201);
    expect(audit()).toEqual({
      organizationId: res.body.id,
      targetId: res.body.id,
      changes: { name: { before: null, after: "Initech" }, status: { before: null, after: "active" } }
    });
  });

  test("ORG_CREATE with a taken name: 409, no audit", async () => {
    expect((await call("POST", "/orgs", { name: "Acme" })).status).toBe(409);
    expect(state.audits).toEqual([]);
  });

  test("ORG_UPDATE rename: only the name, read under the row lock, audited after commit", async () => {
    expect((await call("PUT", `/orgs/${ACME}`, { name: "Acme Corp" })).status).toBe(200);
    expect(audit()).toEqual({ organizationId: ACME, targetId: ACME, changes: { name: { before: "Acme", after: "Acme Corp" } } });
    expect(txEvents()).toEqual([
      "begin",
      "SELECT name, status_id FROM",
      "UPDATE organizations SET name",
      "commit",
      "release",
      "audit"
    ]);
  });

  test("ORG_UPDATE archiving by status: users rows, then the org row, then the writes", async () => {
    expect((await call("PUT", `/orgs/${ACME}`, { statusId: ARCHIVED, name: "Acme Old" })).status).toBe(200);
    expect(audit().changes).toEqual({
      name: { before: "Acme", after: "Acme Old" },
      status: { before: "active", after: "archived" }
    });
    expect(txEvents()).toEqual([
      "begin",
      "SELECT id FROM users",
      "SELECT name, status_id FROM",
      "UPDATE organizations SET name",
      "UPDATE sessions s JOIN",
      "UPDATE gateway_tokens SET revoked_UTC",
      "commit",
      "release",
      "audit"
    ]);
  });

  test("ORG_UPDATE of a missing org: 404, rolled back, no audit", async () => {
    expect((await call("PUT", "/orgs/99", { name: "Ghost" })).status).toBe(404);
    expect(state.events).toContain("rollback");
    expect(state.events.some((e) => e.startsWith("UPDATE"))).toBe(false);
    expect(state.audits).toEqual([]);
  });

  test("ORG_ARCHIVE: status active → archived; lock order users, org", async () => {
    expect((await call("POST", `/orgs/${ACME}/archive`)).status).toBe(200);
    expect(audit()).toEqual({ organizationId: ACME, targetId: ACME, changes: { status: { before: "active", after: "archived" } } });
    expect(txEvents()).toEqual([
      "begin",
      "SELECT id FROM users",
      "SELECT name, status_id FROM",
      "UPDATE organizations SET status_id",
      "UPDATE sessions s JOIN",
      "UPDATE gateway_tokens SET revoked_UTC",
      "commit",
      "release",
      "audit"
    ]);
  });

  test("ORG_ARCHIVE re-run after a deadlock writes one audit row, with the re-read before", async () => {
    state.deadlockSql = "UPDATE gateway_tokens";
    expect((await call("POST", `/orgs/${ACME}/archive`)).status).toBe(200);
    expect(state.events.filter((e) => e === "begin")).toHaveLength(2);
    expect(state.audits).toHaveLength(1);
    expect(audit().changes).toEqual({ status: { before: "active", after: "archived" } });
  });

  test("ORG_ARCHIVE of a missing org: 404, no audit", async () => {
    expect((await call("POST", "/orgs/99/archive")).status).toBe(404);
    expect(state.audits).toEqual([]);
  });

  test("ORG_UNARCHIVE: status archived → active, in a transaction", async () => {
    expect((await call("POST", `/orgs/${GLOBEX}/unarchive`)).status).toBe(200);
    expect(audit()).toEqual({ organizationId: GLOBEX, targetId: GLOBEX, changes: { status: { before: "archived", after: "active" } } });
    expect(txEvents()).toEqual(["begin", "SELECT name, status_id FROM", "UPDATE organizations SET status_id", "commit", "release", "audit"]);
  });

  test("ORG_UNARCHIVE of an active org records no change", async () => {
    expect((await call("POST", `/orgs/${ACME}/unarchive`)).status).toBe(200);
    expect(audit().changes).toEqual({});
  });
});

describe("API audit changes", () => {
  test("API_CREATE: before null, after every created field", async () => {
    const res = await call("POST", "/apis", {
      organizationId: ACME, name: "Payments", basePath: "/acme/payments", targetUrl: "https://93.184.215.14/pay", isPublic: true
    });
    expect(res.status).toBe(201);
    expect(audit()).toEqual({
      organizationId: ACME,
      targetId: res.body.id,
      changes: {
        organizationId: { before: null, after: ACME },
        name: { before: null, after: "Payments" },
        basePath: { before: null, after: "/acme/payments" },
        targetUrl: { before: null, after: "https://93.184.215.14/pay" },
        isPublic: { before: null, after: true },
        isEnabled: { before: null, after: true },
        alwaysOn: { before: null, after: false }
      }
    });
  });

  test("API_UPDATE without a path change: changed fields only, locked read in one transaction", async () => {
    caller = ACME_ADMIN as AuthUser;
    const res = await call("PUT", "/apis/1", { name: "Orders v2", isPublic: true, basePath: "/acme/orders", alwaysOn: false });
    expect(res.status).toBe(200);
    expect(audit()).toEqual({
      organizationId: ACME,
      targetId: 1,
      changes: { name: { before: "Orders", after: "Orders v2" }, isPublic: { before: false, after: true } }
    });
    expect(txEvents()).toEqual([
      "begin",
      "SELECT organization_id, name, base_path,",
      "UPDATE api_definitions SET name",
      "commit",
      "release",
      "audit"
    ]);
  });

  test("API_UPDATE with a path change: lock, check, transaction (locked read, update), commit, unlock", async () => {
    const res = await call("PUT", "/apis/1", { basePath: "/acme/orders2", targetUrl: "https://93.184.215.14/v2" });
    expect(res.status).toBe(200);
    expect(audit().changes).toEqual({
      basePath: { before: "/acme/orders", after: "/acme/orders2" },
      targetUrl: { before: "https://93.184.215.14/orders", after: "https://93.184.215.14/v2" }
    });
    expect(state.events.slice(state.events.indexOf("lock")).map((e) => e.split(" ").slice(0, 4).join(" "))).toEqual([
      "lock",
      "SELECT id, organization_id, base_path",
      "begin",
      "SELECT organization_id, name, base_path,",
      "UPDATE api_definitions SET base_path",
      "commit",
      "unlock",
      "release",
      "audit"
    ]);
  });

  test("API_UPDATE moving an API to another org: one row per org, each with only its own values", async () => {
    const res = await call("PUT", "/apis/1", { organizationId: GLOBEX, targetUrl: "https://93.184.215.14/v2" });
    expect(res.status).toBe(200);
    expect(state.audits).toHaveLength(2);
    const move = { before: ACME, after: GLOBEX };
    expect(audit(0)).toEqual({
      organizationId: ACME,
      targetId: 1,
      changes: { organizationId: move, targetUrl: { before: "https://93.184.215.14/orders", after: "[REDACTED]" } }
    });
    expect(audit(1)).toEqual({
      organizationId: GLOBEX,
      targetId: 1,
      changes: { organizationId: move, targetUrl: { before: "[REDACTED]", after: "https://93.184.215.14/v2" } }
    });
    // The source org's row does not carry the request (the new values).
    expect(String(state.audits[0][5])).not.toContain("v2");
  });

  test("API_UPDATE ownership conflict: 409, nothing written, no audit", async () => {
    const res = await call("PUT", "/apis/3", { basePath: "/acme/orders/x" });
    expect(res.status).toBe(409);
    expect(state.events.some((e) => e.startsWith("UPDATE"))).toBe(false);
    expect(state.audits).toEqual([]);
  });

  test("API_UPDATE when the API moved org after the checks: 409, no write, no audit", async () => {
    caller = ACME_ADMIN as AuthUser;
    state.lockedApiOrg = GLOBEX;
    const res = await call("PUT", "/apis/1", { name: "Hijack" });
    expect(res.status).toBe(409);
    expect(state.events).toContain("rollback");
    expect(state.events.some((e) => e.startsWith("UPDATE"))).toBe(false);
    expect(state.audits).toEqual([]);
  });

  test("API_ARCHIVE: isEnabled true → false, in a transaction", async () => {
    expect((await call("POST", "/apis/1/archive")).status).toBe(200);
    expect(audit()).toEqual({ organizationId: ACME, targetId: 1, changes: { isEnabled: { before: true, after: false } } });
    expect(txEvents()).toEqual(["begin", "SELECT organization_id, name, base_path,", "UPDATE api_definitions SET is_enabled", "commit", "release", "audit"]);
    expect(apiById(1)?.is_enabled).toBe(0);
  });

  test("API_UNARCHIVE: isEnabled false → true", async () => {
    expect((await call("POST", "/apis/2/unarchive")).status).toBe(200);
    expect(audit()).toEqual({ organizationId: ACME, targetId: 2, changes: { isEnabled: { before: false, after: true } } });
  });

  test("API_ARCHIVE when the API moved org after the checks: 409, no audit", async () => {
    caller = ACME_ADMIN as AuthUser;
    state.lockedApiOrg = GLOBEX;
    expect((await call("POST", "/apis/1/archive")).status).toBe(409);
    expect(state.audits).toEqual([]);
  });
});
