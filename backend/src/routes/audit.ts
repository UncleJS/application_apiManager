// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
/**
 * The audit log on the admin API, read only. A global admin reads every row;
 * an org admin only the rows of their own organisation (audit_logs.organization_id);
 * plain users none. Rows come newest first and page with a keyset cursor on
 * (created_UTC, id), so a page never repeats or skips rows written meanwhile.
 *
 * Each row carries the actor (user_id), the action, the kind and id of the
 * changed row (entity, target_id) and the before/after values of the fields
 * the action changed (changes). Secret values never reach the table
 * (utils/audit.ts), so nothing here needs redacting.
 */
import { Elysia } from "elysia";
import { DateTime } from "luxon";
import { query as dbQuery, type QueryValue } from "../db/index";
import { requireRole } from "../middleware/requireRole";
import { AuditActionList, AuditList, ErrorResponse, authErrors } from "../schemas/responses";
import type { ProtectedContext } from "../types/http";
import { toUtcIso, toUtcSql } from "../utils/datetime";
import { buildError } from "../utils/errors";

export const AUDIT_DEFAULT_LIMIT = 50;
export const AUDIT_MAX_LIMIT = 200;

type AuditQuery = {
  orgId?: string;
  userId?: string;
  action?: string;
  entity?: string;
  targetId?: string;
  from?: string;
  to?: string;
  cursor?: string;
  limit?: string;
};

type AuditRow = {
  id: number | string;
  created_at_utc: string;
  organization_id: number | string | null;
  organization_name: string | null;
  user_id: number | string | null;
  username: string | null;
  action: string;
  entity: string;
  target_id: number | string | null;
  metadata_json: string | null;
  changes_json: string | null;
};

// An instant with a zone: from/to are compared with UTC columns, so a time
// without Z or an offset would be ambiguous.
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})$/i;
const SQL_TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
const POSITIVE_INT = /^[1-9]\d{0,9}$/;
const CODE = /^[A-Za-z_]{1,64}$/;

export function resolveAuditLimit(raw: unknown): number {
  if (raw === undefined || raw === null || raw === "") return AUDIT_DEFAULT_LIMIT;
  const parsed = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(parsed) || parsed < 1) return AUDIT_DEFAULT_LIMIT;
  return Math.min(parsed, AUDIT_MAX_LIMIT);
}

/** The cursor is the (created_UTC, id) of the last row of a page, opaque to clients. */
export function encodeAuditCursor(createdUtcSql: string, id: number | string): string {
  return Buffer.from(`${createdUtcSql}|${id}`, "utf8").toString("base64url");
}

export function decodeAuditCursor(cursor: string): { createdUtc: string; id: number } | null {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(cursor)) return null;
  const [createdUtc, id, ...rest] = Buffer.from(cursor, "base64url").toString("utf8").split("|");
  if (rest.length > 0 || !createdUtc || !id || !SQL_TIME.test(createdUtc) || !POSITIVE_INT.test(id)) return null;
  return { createdUtc, id: Number(id) };
}

function parseInstant(value: string): string | null {
  const text = value.trim();
  if (!INSTANT.test(text)) return null;
  const instant = DateTime.fromISO(text, { setZone: true });
  return instant.isValid ? toUtcSql(instant) : null;
}

function parseJson(text: string | null): unknown {
  if (text === null || text === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    // A row that predates a format change: show it as stored rather than fail.
    return { unparsed: text };
  }
}

const toNum = (value: number | string | null) => (value === null ? null : Number(value));

export const auditPlugin = new Elysia({ prefix: "/audit-logs" })
  .get("/", async (context) => {
    const { query, authUser, _authError, set } = context as unknown as ProtectedContext<AuditQuery>;
    if (!authUser) { set.status = 401; return _authError; }
    const roleError = requireRole(["global_admin", "org_admin"])(authUser);
    if (roleError) { set.status = roleError.status; return roleError.error; }

    const bad = (message: string) => { set.status = 400; return buildError("INVALID_REQUEST", message); };
    const conditions: string[] = ["1=1"];
    const params: QueryValue[] = [];

    if (authUser.role !== "global_admin") {
      // orgId is ignored: an org admin reads their own organisation only.
      conditions.push("a.organization_id = ?");
      params.push(authUser.organizationId);
    } else if (query?.orgId) {
      if (!POSITIVE_INT.test(query.orgId)) return bad("Invalid orgId");
      conditions.push("a.organization_id = ?");
      params.push(Number(query.orgId));
    }
    if (query?.userId) {
      if (!POSITIVE_INT.test(query.userId)) return bad("Invalid userId");
      conditions.push("a.user_id = ?");
      params.push(Number(query.userId));
    }
    if (query?.action) {
      if (!CODE.test(query.action)) return bad("Invalid action");
      conditions.push("ac.code = ?");
      params.push(query.action);
    }
    if (query?.entity) {
      if (!CODE.test(query.entity)) return bad("Invalid entity");
      conditions.push("ae.name = ?");
      params.push(query.entity);
    }
    if (query?.targetId) {
      if (!POSITIVE_INT.test(query.targetId)) return bad("Invalid targetId");
      conditions.push("a.target_id = ?");
      params.push(Number(query.targetId));
    }
    let from: string | null = null;
    let to: string | null = null;
    if (query?.from) {
      from = parseInstant(query.from);
      if (!from) return bad("Invalid from: use an ISO 8601 instant with Z or an offset");
      conditions.push("a.created_UTC >= ?");
      params.push(from);
    }
    if (query?.to) {
      to = parseInstant(query.to);
      if (!to) return bad("Invalid to: use an ISO 8601 instant with Z or an offset");
      conditions.push("a.created_UTC < ?");
      params.push(to);
    }
    if (from && to && from >= to) return bad("from must be before to");
    if (query?.cursor) {
      const cursor = decodeAuditCursor(query.cursor);
      if (!cursor) return bad("Invalid cursor");
      conditions.push("(a.created_UTC < ? OR (a.created_UTC = ? AND a.id < ?))");
      params.push(cursor.createdUtc, cursor.createdUtc, cursor.id);
    }

    const limit = resolveAuditLimit(query?.limit);
    // One extra row tells whether there is a next page. With an org filter the
    // plan uses idx_audit_org_time, without one idx_audit_time; both end in
    // the primary key, so ORDER BY created_UTC, id needs no filesort.
    const rows = await dbQuery<AuditRow[]>(
      `SELECT a.id, a.created_UTC AS created_at_utc, a.organization_id, o.name AS organization_name,
              a.user_id, u.username, ac.code AS action, ae.name AS entity, a.target_id,
              a.metadata_json, a.changes_json
         FROM audit_logs a
         JOIN audit_actions ac ON ac.id = a.action_id
         JOIN audit_entities ae ON ae.id = a.entity_id
         LEFT JOIN organizations o ON o.id = a.organization_id
         LEFT JOIN users u ON u.id = a.user_id
        WHERE ${conditions.join(" AND ")}
        ORDER BY a.created_UTC DESC, a.id DESC
        LIMIT ?`,
      [...params, limit + 1]
    );
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page.map((row) => ({
        id: Number(row.id),
        created_at_utc: toUtcIso(row.created_at_utc),
        organization_id: toNum(row.organization_id),
        organization_name: row.organization_name,
        user_id: toNum(row.user_id),
        username: row.username,
        action: row.action,
        entity: row.entity,
        target_id: toNum(row.target_id),
        metadata: parseJson(row.metadata_json) ?? {},
        changes: parseJson(row.changes_json)
      })),
      next_cursor: rows.length > limit && last ? encodeAuditCursor(last.created_at_utc, last.id) : null
    };
  }, { response: { 200: AuditList, 400: ErrorResponse, ...authErrors } })
  .get("/actions", async (context) => {
    const { authUser, _authError, set } = context as unknown as ProtectedContext;
    if (!authUser) { set.status = 401; return _authError; }
    const roleError = requireRole(["global_admin", "org_admin"])(authUser);
    if (roleError) { set.status = roleError.status; return roleError.error; }
    const rows = await dbQuery<{ code: string }[]>("SELECT code FROM audit_actions ORDER BY code");
    return { items: rows.map((row) => row.code) };
  }, { response: { 200: AuditActionList, ...authErrors } });
