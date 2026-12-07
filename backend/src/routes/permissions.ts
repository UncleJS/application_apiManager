// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { Elysia, t } from "elysia";
import { db } from "../db/client";
import { sql } from "drizzle-orm";
import { buildError } from "../utils/errors";
import { logAudit } from "../logging";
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
      await db.execute(
        sql`INSERT IGNORE INTO user_api_permissions (user_id, api_id, created_UTC) VALUES (${body.userId}, ${body.apiId}, ${now})`
      );
      await logAudit({
        organizationId: userOrgId,
        userId: authUser.id,
        actionCode: "PERMISSION_ASSIGN",
        entityName: "permission",
        entityId: body.apiId,
        metadata: body,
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
      await db.execute(
        sql`DELETE FROM user_api_permissions WHERE user_id = ${body.userId} AND api_id = ${body.apiId}`
      );
      await logAudit({
        organizationId: userOrgId,
        userId: authUser.id,
        actionCode: "PERMISSION_UNASSIGN",
        entityName: "permission",
        entityId: body.apiId,
        metadata: body,
        createdAtUtc: nowUtc()
      });
      return { ok: true };
    },
    {
      body: t.Object({ userId: t.Integer({ minimum: 1 }), apiId: t.Integer({ minimum: 1 }) }),
      response: { 200: OkResponse, 404: ErrorResponse, ...authErrors }
    }
  );
