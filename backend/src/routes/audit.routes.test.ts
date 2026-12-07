// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
/**
 * Audit log list (routes/audit.ts) against a fake pool that records the SQL
 * and answers with canned rows. The caller is injected with a derive in place
 * of the session middleware.
 */
import { beforeEach, describe, expect, mock, test } from "bun:test";
import { Elysia } from "elysia";
import type { AuthUser } from "../middleware/authenticate";

type Call = { sql: string; params: unknown[] };
let calls: Call[] = [];
let rows: Record<string, unknown>[] = [];

const execute = async (sqlText: string, params: unknown[] = []) => {
  calls.push({ sql: sqlText, params });
  if (sqlText.startsWith("SELECT code FROM audit_actions")) {
    return [[{ code: "LOGIN_SUCCESS" }, { code: "USER_UPDATE" }], []];
  }
  return [rows, []];
};
const fakePool = { execute, query: execute };
mock.module("../db/client", () => ({ db: { execute: async () => [[], []] }, pool: fakePool }));

const { auditPlugin, decodeAuditCursor, encodeAuditCursor, resolveAuditLimit } = await import("./audit");

let caller: AuthUser | null = null;
const app = new Elysia()
  .derive({ as: "global" }, () => ({
    authUser: caller,
    _authError: { code: "AUTH_REQUIRED", message: "Authorization required", details: {} }
  }))
  .use(auditPlugin);

const GLOBAL = { id: 1, role: "global_admin", organizationId: 1 } as unknown as AuthUser;
const ORG_ADMIN = { id: 2, role: "org_admin", organizationId: 7 } as unknown as AuthUser;
const PLAIN = { id: 3, role: "user", organizationId: 7 } as unknown as AuthUser;

async function get(path: string) {
  const res = await app.handle(new Request(`http://localhost${path}`));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

function row(id: number, created: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    created_at_utc: created,
    organization_id: 7,
    organization_name: "Acme",
    user_id: 2,
    username: "acme-admin",
    action: "USER_UPDATE",
    entity: "user",
    target_id: 9,
    metadata_json: JSON.stringify({ username: "bob" }),
    changes_json: JSON.stringify({ role: { before: "user", after: "org_admin" } }),
    ...extra
  };
}

beforeEach(() => {
  calls = [];
  rows = [];
  caller = GLOBAL;
});

describe("GET /audit-logs", () => {
  test("401 without a caller, 403 for a plain user", async () => {
    caller = null;
    expect((await get("/audit-logs")).status).toBe(401);
    caller = PLAIN;
    expect((await get("/audit-logs")).status).toBe(403);
    expect((await get("/audit-logs/actions")).status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  test("returns rows with parsed metadata and before/after changes, times as ISO Z", async () => {
    rows = [row(5, "2026-12-07 10:00:00")];
    const { status, body } = await get("/audit-logs");
    expect(status).toBe(200);
    expect(body.next_cursor).toBeNull();
    expect(body.items).toEqual([
      {
        id: 5,
        created_at_utc: "2026-12-07T10:00:00.000Z",
        organization_id: 7,
        organization_name: "Acme",
        user_id: 2,
        username: "acme-admin",
        action: "USER_UPDATE",
        entity: "user",
        target_id: 9,
        metadata: { username: "bob" },
        changes: { role: { before: "user", after: "org_admin" } }
      }
    ]);
    expect(calls[0].sql).toContain("ORDER BY a.created_UTC DESC, a.id DESC");
  });

  test("rows without changes (logins, rows before 0009) return changes null", async () => {
    rows = [row(6, "2026-12-07 10:00:00", { action: "LOGIN_SUCCESS", changes_json: null, target_id: null })];
    const { body } = await get("/audit-logs");
    const [item] = body.items as Record<string, unknown>[];
    expect(item.changes).toBeNull();
    expect(item.target_id).toBeNull();
  });

  test("an org admin is held to their own organisation, whatever orgId says", async () => {
    caller = ORG_ADMIN;
    await get("/audit-logs?orgId=99");
    expect(calls[0].sql).toContain("a.organization_id = ?");
    expect(calls[0].params[0]).toBe(7);
    expect(calls[0].params).not.toContain(99);
  });

  test("a global admin filters by org, actor, action, entity, target and time", async () => {
    await get(
      "/audit-logs?orgId=3&userId=4&action=USER_UPDATE&entity=user&targetId=9&from=2026-12-01T00:00:00Z&to=2026-12-07T12:00:00%2B02:00"
    );
    const { sql, params } = calls[0];
    for (const part of ["a.organization_id = ?", "a.user_id = ?", "ac.code = ?", "ae.name = ?", "a.target_id = ?", "a.created_UTC >= ?", "a.created_UTC < ?"]) {
      expect(sql).toContain(part);
    }
    // to was +02:00: stored as UTC.
    expect(params).toEqual([3, 4, "USER_UPDATE", "user", 9, "2026-12-01 00:00:00", "2026-12-07 10:00:00", 51]);
  });

  test("pages with a keyset cursor and one extra row", async () => {
    rows = [row(9, "2026-12-07 10:00:02"), row(8, "2026-12-07 10:00:01"), row(7, "2026-12-07 10:00:01")];
    const first = await get("/audit-logs?limit=2");
    expect((first.body.items as unknown[]).length).toBe(2);
    expect(calls[0].params.at(-1)).toBe(3);
    const cursor = first.body.next_cursor as string;
    expect(decodeAuditCursor(cursor)).toEqual({ createdUtc: "2026-12-07 10:00:01", id: 8 });

    rows = [row(7, "2026-12-07 10:00:01")];
    const second = await get(`/audit-logs?limit=2&cursor=${cursor}`);
    expect(second.body.next_cursor).toBeNull();
    expect(calls[1].sql).toContain("(a.created_UTC < ? OR (a.created_UTC = ? AND a.id < ?))");
    expect(calls[1].params).toEqual(["2026-12-07 10:00:01", "2026-12-07 10:00:01", 8, 3]);
  });

  test.each([
    ["orgId=abc"],
    ["userId=-1"],
    ["targetId=1.5"],
    ["action=DROP%20TABLE"],
    ["entity=user;"],
    ["from=2026-12-01"],
    ["from=2026-12-01T00:00:00"],
    ["to=yesterday"],
    ["from=2026-12-02T00:00:00Z&to=2026-12-01T00:00:00Z"],
    ["cursor=not-a-cursor"],
    [`cursor=${Buffer.from("2026-12-07 10:00:01|0").toString("base64url")}`]
  ])("400 for %s", async (qs) => {
    const { status, body } = await get(`/audit-logs?${qs}`);
    expect(status).toBe(400);
    expect((body as { code?: string }).code ?? (body as { error?: { code: string } }).error?.code).toBe("INVALID_REQUEST");
    expect(calls).toHaveLength(0);
  });
});

describe("GET /audit-logs/actions", () => {
  test("lists the action codes for an org admin", async () => {
    caller = ORG_ADMIN;
    const { status, body } = await get("/audit-logs/actions");
    expect(status).toBe(200);
    expect(body.items).toEqual(["LOGIN_SUCCESS", "USER_UPDATE"]);
  });
});

describe("audit helpers", () => {
  test("limit defaults to 50 and stops at 200", () => {
    expect(resolveAuditLimit(undefined)).toBe(50);
    expect(resolveAuditLimit("0")).toBe(50);
    expect(resolveAuditLimit("500")).toBe(200);
    expect(resolveAuditLimit("20")).toBe(20);
  });

  test("cursor round-trips and rejects tampering", () => {
    expect(decodeAuditCursor(encodeAuditCursor("2026-12-07 10:00:00", 42))).toEqual({ createdUtc: "2026-12-07 10:00:00", id: 42 });
    expect(decodeAuditCursor(Buffer.from("2026-12-07 10:00:00|42|x").toString("base64url"))).toBeNull();
    expect(decodeAuditCursor(Buffer.from("2026-12-07|42").toString("base64url"))).toBeNull();
    expect(decodeAuditCursor("%%%")).toBeNull();
  });
});
