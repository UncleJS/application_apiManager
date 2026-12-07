// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { Elysia, t } from "elysia";
import { db } from "../db/client";
import { sql } from "drizzle-orm";
import { buildError } from "../utils/errors";
import { logAudit } from "../logging";
import { withTransaction } from "../db/index";
import { auditChanges } from "../utils/audit";
import { nowUtc } from "../utils/datetime";
import { requireRole } from "../middleware/requireRole";
import { checkUserManagement, loadTargetUser } from "../authz";
import type { ProtectedContext } from "../types/http";
import { PermissionList, OkResponse, ErrorResponse, authErrors } from "../schemas/responses";

type PermissionsQuery = {
  userId?: string;
};

type PermissionBody = {
  userId: number;
  apiId: number;
};

async function ensureSameOrg(userId: number, apiId: number): Promise<boolean> {
  const rows = await db.execute(
    sql`SELECT u.organization_id as userOrg, a.organization_id as apiOrg FROM users u JOIN api_definitions a ON a.id = ${apiId} WHERE u.id = ${userId}`
  );
  const data = rows[0] as unknown as { userOrg: number; apiOrg: number }[];
  if (!data || data.length === 0) {
    return false;
  }
  return data[0].userOrg === data[0].apiOrg;
}

async function getUserOrganizationId(userId: number): Promise<number | null> {
  const rows = await db.execute(sql`SELECT organization_id FROM users WHERE id = ${userId}`);
  const data = rows[0] as unknown as { organization_id: number }[];
  return data[0]?.organization_id ?? null;
}

/** The permission row (null when there is none) and whether this request changed it. */
type PermissionChange = { id: number | null; changed: boolean };

/**
 * Assigns `apiId` to `userId`, idempotently. The INSERT IGNORE goes first: it
 * creates the row or, on the unique (user_id, api_id) key, takes a shared lock
 * on the existing one, so its affected-row count is the before value. No
 * gap-locking SELECT ... FOR UPDATE before the insert: two concurrent assigns
 * into the same index gap would then deadlock. The id of a row that was
 * already there is read under the shared lock the insert already holds (no
 * lock upgrade, so two no-op assigns cannot deadlock either).
 */
function assignPermission(userId: number, apiId: number, now: string): Promise<PermissionChange> {
  return withTransaction(async (q) => {
    const result = await q<{ affectedRows: number; insertId: number | string }>(
      "INSERT IGNORE INTO user_api_permissions (user_id, api_id, created_UTC) VALUES (?, ?, ?)",
      [userId, apiId, now]
    );
    if (Number(result.affectedRows) === 1) {
      return { id: Number(result.insertId), changed: true };
    }
    const rows = await q<{ id: number | string }[]>(
      "SELECT id FROM user_api_permissions WHERE user_id = ? AND api_id = ? LOCK IN SHARE MODE",
      [userId, apiId]
    );
    return { id: rows[0] === undefined ? null : Number(rows[0].id), changed: false };
  });
}

/**
 * Removes the assignment of `apiId` to `userId`: locks the row first (FOR
 * UPDATE) so the audit's before value is the row this transaction deletes.
 * Only that row (or, when it is missing, the index gap) is locked, and nothing
 * is inserted after it, so this cannot form a lock cycle.
 */
function unassignPermission(userId: number, apiId: number): Promise<PermissionChange> {
  return withTransaction(async (q) => {
    const rows = await q<{ id: number | string }[]>(
      "SELECT id FROM user_api_permissions WHERE user_id = ? AND api_id = ? FOR UPDATE",
      [userId, apiId]
    );
    if (rows[0] === undefined) return { id: null, changed: false };
    const id = Number(rows[0].id);
    await q("DELETE FROM user_api_permissions WHERE id = ?", [id]);
    return { id, changed: true };
  });
}

export const permissionsPlugin = new Elysia({ prefix: "/permissions" })
  .get("/", async (context) => {
    const { query, authUser, _authError, set } = context as unknown as ProtectedContext<PermissionsQuery>;
    if (!authUser) { set.status = 401; return _authError; }
    const roleError = requireRole(["global_admin", "org_admin"])(authUser);
    if (roleError) { set.status = roleError.status; return roleError.error; }
    if (!query.userId) { set.status = 400; return buildError("INVALID_REQUEST", "userId required"); }
    const userId = Number.parseInt(query.userId, 10);
    if (Number.isNaN(userId)) { set.status = 400; return buildError("INVALID_REQUEST", "userId required"); }
    const userOrgId = await getUserOrganizationId(userId);
    if (!userOrgId) { set.status = 404; return buildError("NOT_FOUND", "User not found"); }
    if (authUser.role === "org_admin" && userOrgId !== authUser.organizationId) {
      set.status = 403;
      return buildError("FORBIDDEN", "Cannot view permissions outside your organization");
    }
    const rows = await db.execute(sql`SELECT api_id FROM user_api_permissions WHERE user_id = ${userId}`);
    const data = rows[0] as unknown as { api_id: number }[];
    return { items: data.map((row) => row.api_id) };
  }, { response: { 200: PermissionList, 400: ErrorResponse, 404: ErrorResponse, ...authErrors } })
  .post(
    "/assign",
    async (context) => {
      const { body, authUser, _authError, set } = context as unknown as ProtectedContext<Record<string, unknown>, PermissionBody>;
      if (!authUser) { set.status = 401; return _authError; }
      const roleError = requireRole(["global_admin", "org_admin"])(authUser);
      if (roleError) { set.status = roleError.status; return roleError.error; }
      const sameOrg = await ensureSameOrg(body.userId, body.apiId);
      if (!sameOrg) { set.status = 403; return buildError("FORBIDDEN", "Cannot assign across organizations"); }
      const target = await loadTargetUser(body.userId);
      if (!target) { set.status = 404; return buildError("NOT_FOUND", "User not found"); }
      const manageError = checkUserManagement(authUser, target);
      if (manageError) { set.status = manageError.status; return manageError.error; }
      const userOrgId = target.organization_id;
      const now = nowUtc();
      const assigned = await assignPermission(body.userId, body.apiId, now);
      const fields = { userId: body.userId, apiId: body.apiId };
      await logAudit({
        organizationId: userOrgId,
        userId: authUser.id,
        actionCode: "PERMISSION_ASSIGN",
        // The user_api_permissions row; userId and apiId are in the changes.
        entityName: "permission",
        entityId: assigned.id,
        metadata: body,
        // Already assigned: nothing changed (empty changes).
        changes: auditChanges(assigned.changed ? null : fields, fields),
        createdAtUtc: now
      });
      return { ok: true };
    },
    {
      body: t.Object({ userId: t.Integer({ minimum: 1 }), apiId: t.Integer({ minimum: 1 }) }),
      response: { 200: OkResponse, 404: ErrorResponse, ...authErrors }
    }
  )
  .post(
    "/unassign",
    async (context) => {
      const { body, authUser, _authError, set } = context as unknown as ProtectedContext<Record<string, unknown>, PermissionBody>;
      if (!authUser) { set.status = 401; return _authError; }
      const roleError = requireRole(["global_admin", "org_admin"])(authUser);
      if (roleError) { set.status = roleError.status; return roleError.error; }
      const sameOrg = await ensureSameOrg(body.userId, body.apiId);
      if (!sameOrg) { set.status = 403; return buildError("FORBIDDEN", "Cannot unassign across organizations"); }
      const target = await loadTargetUser(body.userId);
      if (!target) { set.status = 404; return buildError("NOT_FOUND", "User not found"); }
      const manageError = checkUserManagement(authUser, target);
      if (manageError) { set.status = manageError.status; return manageError.error; }
      const userOrgId = target.organization_id;
      const removed = await unassignPermission(body.userId, body.apiId);
      const fields = { userId: body.userId, apiId: body.apiId };
      await logAudit({
        organizationId: userOrgId,
        userId: authUser.id,
        actionCode: "PERMISSION_UNASSIGN",
        // The deleted user_api_permissions row (null when there was none).
        entityName: "permission",
        entityId: removed.id,
        metadata: body,
        // Not assigned: nothing changed (empty changes).
        changes: auditChanges(removed.changed ? fields : null, null),
        createdAtUtc: nowUtc()
      });
      return { ok: true };
    },
    {
      body: t.Object({ userId: t.Integer({ minimum: 1 }), apiId: t.Integer({ minimum: 1 }) }),
      response: { 200: OkResponse, 404: ErrorResponse, ...authErrors }
    }
  );
