// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { Elysia, t } from "elysia";
import { db } from "../db/client";
import { sql } from "drizzle-orm";
import { buildError } from "../utils/errors";
import { isFiveMinuteIncrement, isValidTime } from "../utils/time";
import { logAudit } from "../logging";
import { nowUtc } from "../utils/datetime";
import { serializeUtcFields } from "../utils/datetime";
import { requireRole } from "../middleware/requireRole";
import { checkUserManagement, loadTargetUser } from "../authz";
import type { AuthUser } from "../middleware/authenticate";
import { TransactionRefused, withTransaction, type Query, type QueryValue } from "../db/index";
import { auditChanges } from "../utils/audit";
import { resolveListLimit } from "../utils/listLimit";
import type { ProtectedContext } from "../types/http";
import { WindowList, OkResponse, IdResponse, ErrorResponse, authErrors } from "../schemas/responses";
import { config } from "../config";

type WindowsQuery = {
  subjectType?: string;
  subjectId?: string;
  limit?: string;
};

type WindowBody = {
  subjectType: "user" | "api";
  subjectId: number;
  dayOfWeek?: number;
  startTime?: string;
  endTime?: string;
  isActive?: boolean;
};

type WindowParams = {
  id: string;
};

async function getSubjectOrganizationId(subjectType: "user" | "api", subjectId: number): Promise<number | null> {
  if (subjectType === "user") {
    const rows = await db.execute(sql`SELECT organization_id FROM users WHERE id = ${subjectId}`);
    const data = rows[0] as unknown as { organization_id: number }[];
    return data[0]?.organization_id ?? null;
  }

  const rows = await db.execute(sql`SELECT organization_id FROM api_definitions WHERE id = ${subjectId}`);
  const data = rows[0] as unknown as { organization_id: number }[];
  return data[0]?.organization_id ?? null;
}

type WindowScope = { organizationId: number; subjectType: "user" | "api"; subjectId: number };

async function getWindowScope(windowId: number): Promise<WindowScope | null> {
  const rows = await db.execute(
    sql`SELECT COALESCE(u.organization_id, a.organization_id) as organization_id, w.subject_type, w.subject_id
        FROM access_windows w
        LEFT JOIN users u ON w.subject_type = 'user' AND u.id = w.subject_id
        LEFT JOIN api_definitions a ON w.subject_type = 'api' AND a.id = w.subject_id
        WHERE w.id = ${windowId}`
  );
  const data = rows[0] as unknown as { organization_id: number; subject_type: "user" | "api"; subject_id: number }[];
  return data[0]?.organization_id
    ? { organizationId: data[0].organization_id, subjectType: data[0].subject_type, subjectId: Number(data[0].subject_id) }
    : null;
}

/**
 * Changing a USER's windows changes when that user may call APIs, so it follows
 * the same rule as editing the user (see authz.ts): an org_admin can't change a
 * global_admin's or a peer org_admin's windows. API windows only need the org check.
 */
async function ensureWindowSubjectAccess(authUser: AuthUser, subjectType: "user" | "api", subjectId: number) {
  if (subjectType !== "user") {
    return null;
  }
  const target = await loadTargetUser(subjectId);
  if (!target) {
    return { error: buildError("NOT_FOUND", "Subject not found"), status: 404 };
  }
  return checkUserManagement(authUser, target);
}

function ensureWindowAccess(authUser: AuthUser, organizationId: number) {
  const roleError = requireRole(["global_admin", "org_admin"])(authUser);
  if (roleError) {
    return roleError;
  }

  if (authUser.role === "org_admin" && organizationId !== authUser.organizationId) {
    return { error: buildError("FORBIDDEN", "Cannot manage windows outside your organization"), status: 403 };
  }

  return null;
}

type WindowRow = {
  subject_type: string;
  subject_id: number | string;
  day_of_week: number | string;
  start_time: string;
  end_time: string;
  is_active: number | string;
};

/** The audited fields of a window, by API field name. */
export type WindowFields = {
  subjectType: string;
  subjectId: number;
  dayOfWeek: number;
  startTime: string;
  endTime: string;
  isActive: boolean;
};

/**
 * Locks one access_windows row (FOR UPDATE) and returns its audited fields.
 * Call it first in the transaction (see lockUserRow on ER_CHECKREAD), or again
 * after a write to read the row as written (the lock is already held).
 */
async function lockWindowRow(q: Query, windowId: number): Promise<WindowFields | undefined> {
  const rows = await q<WindowRow[]>(
    "SELECT subject_type, subject_id, day_of_week, start_time, end_time, is_active FROM access_windows WHERE id = ? FOR UPDATE",
    [windowId]
  );
  const row = rows[0];
  return row === undefined
    ? undefined
    : {
        subjectType: row.subject_type,
        subjectId: Number(row.subject_id),
        dayOfWeek: Number(row.day_of_week),
        startTime: String(row.start_time),
        endTime: String(row.end_time),
        isActive: Number(row.is_active) === 1
      };
}

type WindowChange = { before: WindowFields; after: WindowFields };

/**
 * Updates one window in a transaction that locks its row first, and returns
 * the row before and after the update for the audit (written after commit:
 * withTransaction may re-run this on a deadlock). A window that is gone
 * answers 404.
 */
function updateWindow(windowId: number, assignments: string[], values: QueryValue[]): Promise<WindowChange> {
  return withTransaction(async (q) => {
    const before = await lockWindowRow(q, windowId);
    if (!before) throw new TransactionRefused(404, "NOT_FOUND", "Window not found");
    await q(`UPDATE access_windows SET ${assignments.join(", ")} WHERE id = ?`, [...values, windowId]);
    const after = await lockWindowRow(q, windowId);
    if (!after) throw new Error("access window vanished under its row lock");
    return { before, after };
  });
}

function refusal(error: unknown, set: { status?: number | string }) {
  if (!(error instanceof TransactionRefused)) throw error;
  set.status = error.status;
  return buildError(error.code, error.message);
}

function validateTimes(startTime?: string, endTime?: string): string | null {
  if (startTime && (!isValidTime(startTime) || !isFiveMinuteIncrement(startTime))) {
    return "Invalid start time";
  }
  if (endTime && (!isValidTime(endTime) || !isFiveMinuteIncrement(endTime))) {
    return "Invalid end time";
  }
  return null;
}

export const windowsPlugin = new Elysia({ prefix: "/windows" })
  .get("/", async (context) => {
    const { query, authUser, _authError, set } = context as unknown as ProtectedContext<WindowsQuery>;
    if (!authUser) { set.status = 401; return _authError; }
    const subjectType = query.subjectType as string | undefined;
    const subjectId = query.subjectId ? Number.parseInt(query.subjectId, 10) : Number.NaN;
    if (!subjectType || Number.isNaN(subjectId)) {
      set.status = 400;
      return buildError("INVALID_REQUEST", "subjectType and subjectId required");
    }
    if (subjectType !== "user" && subjectType !== "api") {
      set.status = 400;
      return buildError("INVALID_REQUEST", "Invalid subjectType");
    }
    const organizationId = await getSubjectOrganizationId(subjectType, subjectId);
    if (!organizationId) { set.status = 404; return buildError("NOT_FOUND", "Subject not found"); }
    const accessError = ensureWindowAccess(authUser, organizationId);
    if (accessError) { set.status = accessError.status; return accessError.error; }
    const limit = resolveListLimit(query.limit);
    const rows = await db.execute(
      sql`SELECT id, subject_type, subject_id, day_of_week, start_time, end_time, is_active, created_UTC AS created_at_utc FROM access_windows WHERE subject_type = ${subjectType} AND subject_id = ${subjectId} ORDER BY id ASC LIMIT ${limit}`
    );
    // start_time and end_time are wall-clock times in this zone (ACCESS_WINDOW_TZ).
    return { ...serializeUtcFields({ items: rows[0] }), timeZone: config.accessWindowTimeZone };
  }, { response: { 200: WindowList, 400: ErrorResponse, 404: ErrorResponse, ...authErrors } })
  .post(
    "/",
    async (context) => {
      const { body, authUser, _authError, set } = context as unknown as ProtectedContext<Record<string, unknown>, WindowBody>;
      if (!authUser) { set.status = 401; return _authError; }
      if (body.dayOfWeek === undefined || !body.startTime || !body.endTime) {
        set.status = 400;
        return buildError("INVALID_REQUEST", "dayOfWeek, startTime, and endTime are required");
      }
      const organizationId = await getSubjectOrganizationId(body.subjectType, body.subjectId);
      if (!organizationId) { set.status = 404; return buildError("NOT_FOUND", "Subject not found"); }
      const accessError = ensureWindowAccess(authUser, organizationId);
      if (accessError) { set.status = accessError.status; return accessError.error; }
      const subjectError = await ensureWindowSubjectAccess(authUser, body.subjectType, body.subjectId);
      if (subjectError) { set.status = subjectError.status; return subjectError.error; }
      const timeError = validateTimes(body.startTime, body.endTime);
      if (timeError) { set.status = 400; return buildError("INVALID_TIME", timeError); }
      const now = nowUtc();
      // The insert and the read-back (the row as stored, e.g. "08:00" as
      // "08:00:00") in one transaction; the audit goes after the commit.
      const created = await withTransaction(async (q) => {
        const result = await q<{ insertId: number | string }>(
          "INSERT INTO access_windows (subject_type, subject_id, day_of_week, start_time, end_time, is_active, created_UTC) VALUES (?, ?, ?, ?, ?, 1, ?)",
          [body.subjectType, body.subjectId, body.dayOfWeek, body.startTime, body.endTime, now] as QueryValue[]
        );
        const id = Number(result.insertId);
        const row = await lockWindowRow(q, id);
        if (!row) throw new Error("access window vanished under its row lock");
        return { id, row };
      });
      const createdId = created.id;
      await logAudit({
        organizationId,
        userId: authUser.id,
        actionCode: "WINDOW_CREATE",
        entityName: "window",
        entityId: createdId,
        metadata: body,
        changes: auditChanges(null, created.row),
        createdAtUtc: now
      });
      set.status = 201;
      return { id: createdId };
    },
    {
      body: t.Object({
        subjectType: t.Union([t.Literal("user"), t.Literal("api")]),
        subjectId: t.Integer({ minimum: 1 }),
        dayOfWeek: t.Integer({ minimum: 1, maximum: 7 }),
        startTime: t.String({ maxLength: 8 }),
        endTime: t.String({ maxLength: 8 })
      }),
      response: { 201: IdResponse, 400: ErrorResponse, 404: ErrorResponse, ...authErrors }
    }
  )
  .put(
    "/:id",
    async (context) => {
      const { params, body, authUser, _authError, set } = context as unknown as ProtectedContext<Record<string, unknown>, WindowBody, WindowParams>;
      if (!authUser) { set.status = 401; return _authError; }
      const windowId = Number.parseInt(params.id, 10);
      if (Number.isNaN(windowId)) { set.status = 400; return buildError("INVALID_REQUEST", "Invalid window id"); }
      const scope = await getWindowScope(windowId);
      if (!scope) { set.status = 404; return buildError("NOT_FOUND", "Window not found"); }
      const accessError = ensureWindowAccess(authUser, scope.organizationId);
      if (accessError) { set.status = accessError.status; return accessError.error; }
      const subjectError = await ensureWindowSubjectAccess(authUser, scope.subjectType, scope.subjectId);
      if (subjectError) { set.status = subjectError.status; return subjectError.error; }
      const timeError = validateTimes(body.startTime, body.endTime);
      if (timeError) { set.status = 400; return buildError("INVALID_TIME", timeError); }

      const updates: string[] = [];
      const values: QueryValue[] = [];
      if (body.dayOfWeek !== undefined) { updates.push("day_of_week = ?"); values.push(body.dayOfWeek); }
      if (body.startTime !== undefined) { updates.push("start_time = ?"); values.push(body.startTime); }
      if (body.endTime !== undefined) { updates.push("end_time = ?"); values.push(body.endTime); }
      if (body.isActive !== undefined) { updates.push("is_active = ?"); values.push(body.isActive ? 1 : 0); }

      if (updates.length === 0) { set.status = 400; return buildError("INVALID_REQUEST", "No updates provided"); }
      let change: WindowChange;
      try {
        change = await updateWindow(windowId, updates, values);
      } catch (error) {
        return refusal(error, set);
      }

      await logAudit({
        organizationId: scope.organizationId,
        userId: authUser.id,
        actionCode: "WINDOW_UPDATE",
        entityName: "window",
        entityId: windowId,
        metadata: body,
        changes: auditChanges(change.before, change.after),
        createdAtUtc: nowUtc()
      });
      return { ok: true };
    },
    {
      body: t.Object({
        dayOfWeek: t.Optional(t.Integer({ minimum: 1, maximum: 7 })),
        startTime: t.Optional(t.String({ maxLength: 8 })),
        endTime: t.Optional(t.String({ maxLength: 8 })),
        isActive: t.Optional(t.Boolean())
      }),
      response: { 200: OkResponse, 400: ErrorResponse, 404: ErrorResponse, ...authErrors }
    }
  )
  .post("/:id/archive", async (context) => {
    const { params, authUser, _authError, set } = context as unknown as ProtectedContext<Record<string, unknown>, unknown, WindowParams>;
    if (!authUser) { set.status = 401; return _authError; }
    const windowId = Number.parseInt(params.id, 10);
    if (Number.isNaN(windowId)) { set.status = 400; return buildError("INVALID_REQUEST", "Invalid window id"); }
    const scope = await getWindowScope(windowId);
    if (!scope) { set.status = 404; return buildError("NOT_FOUND", "Window not found"); }
    const accessError = ensureWindowAccess(authUser, scope.organizationId);
    if (accessError) { set.status = accessError.status; return accessError.error; }
    const subjectError = await ensureWindowSubjectAccess(authUser, scope.subjectType, scope.subjectId);
    if (subjectError) { set.status = subjectError.status; return subjectError.error; }
    let change: WindowChange;
    try {
      change = await updateWindow(windowId, ["is_active = 0"], []);
    } catch (error) {
      return refusal(error, set);
    }
    await logAudit({
      organizationId: scope.organizationId,
      userId: authUser.id,
      actionCode: "WINDOW_ARCHIVE",
      entityName: "window",
      entityId: windowId,
      metadata: {},
      changes: auditChanges(change.before, change.after),
      createdAtUtc: nowUtc()
    });
    return { ok: true };
  }, { response: { 200: OkResponse, 400: ErrorResponse, 404: ErrorResponse, ...authErrors } })
  .post("/:id/unarchive", async (context) => {
    const { params, authUser, _authError, set } = context as unknown as ProtectedContext<Record<string, unknown>, unknown, WindowParams>;
    if (!authUser) { set.status = 401; return _authError; }
    const windowId = Number.parseInt(params.id, 10);
    if (Number.isNaN(windowId)) { set.status = 400; return buildError("INVALID_REQUEST", "Invalid window id"); }
    const scope = await getWindowScope(windowId);
    if (!scope) { set.status = 404; return buildError("NOT_FOUND", "Window not found"); }
    const accessError = ensureWindowAccess(authUser, scope.organizationId);
    if (accessError) { set.status = accessError.status; return accessError.error; }
    const subjectError = await ensureWindowSubjectAccess(authUser, scope.subjectType, scope.subjectId);
    if (subjectError) { set.status = subjectError.status; return subjectError.error; }
    let change: WindowChange;
    try {
      change = await updateWindow(windowId, ["is_active = 1"], []);
    } catch (error) {
      return refusal(error, set);
    }
    await logAudit({
      organizationId: scope.organizationId,
      userId: authUser.id,
      actionCode: "WINDOW_UNARCHIVE",
      entityName: "window",
      entityId: windowId,
      metadata: {},
      changes: auditChanges(change.before, change.after),
      createdAtUtc: nowUtc()
    });
    return { ok: true };
  }, { response: { 200: OkResponse, 400: ErrorResponse, 404: ErrorResponse, ...authErrors } });
