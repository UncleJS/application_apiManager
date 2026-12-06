import { Elysia, t } from "elysia";
import { db } from "../db/client";
import { sql } from "drizzle-orm";
import { hashPassword } from "../auth";
import { revokeSessionsForUser } from "../sessions";
import { resolveListLimit } from "../utils/listLimit";
import { buildError } from "../utils/errors";
import { logAudit } from "../logging";
import { nowUtc } from "../utils/datetime";
import { serializeUtcFields } from "../utils/datetime";
import { requireRole } from "../middleware/requireRole";
import { query, type QueryValue } from "../db/index";
import { checkUserManagement, loadTargetUser } from "../authz";
import type { ProtectedContext } from "../types/http";
import { UserList, OkResponse, IdResponse, ErrorResponse, authErrors } from "../schemas/responses";

type UserBody = {
  username?: string;
  password?: string;
  organizationId?: number;
  roleId?: number;
  statusId?: number;
};

type UserParams = {
  id: string;
};

async function getRoleName(roleId: number): Promise<string> {
  const rows = await db.execute(sql`SELECT name FROM roles WHERE id = ${roleId}`);
  const data = rows[0] as unknown as { name: string }[];
  if (!data || data.length === 0) {
    throw new Error(`Missing role ${roleId}`);
  }
  return data[0].name;
}

function isDuplicateEntryError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ER_DUP_ENTRY";
}

export const usersPlugin = new Elysia({ prefix: "/users" })
  .get("/", async (context) => {
    const { authUser, _authError, set } = context as unknown as ProtectedContext;
    if (!authUser) { set.status = 401; return _authError; }
    const roleError = requireRole(["global_admin", "org_admin"])(authUser);
    if (roleError) { set.status = roleError.status; return roleError.error; }
    const limit = resolveListLimit((context as unknown as ProtectedContext<{ limit?: string }>).query?.limit);
    const rows = await db.execute(
      sql`SELECT u.id, u.username, u.organization_id, o.name as organization_name, u.role_id, r.name as role_name, u.status_id, s.name as status_name, u.created_at_utc, u.updated_at_utc FROM users u JOIN organizations o ON u.organization_id = o.id JOIN roles r ON u.role_id = r.id JOIN user_statuses s ON u.status_id = s.id WHERE ${authUser.role} = 'global_admin' OR u.organization_id = ${authUser.organizationId} ORDER BY u.id ASC LIMIT ${limit}`
    );
    return serializeUtcFields({ items: rows[0] });
  }, { response: { 200: UserList, ...authErrors } })
  .post(
    "/",
    async (context) => {
      const { body, authUser, _authError, set } = context as unknown as ProtectedContext<Record<string, unknown>, UserBody>;
      if (!authUser) { set.status = 401; return _authError; }
      const roleError = requireRole(["global_admin", "org_admin"])(authUser);
      if (roleError) { set.status = roleError.status; return roleError.error; }

      if (body.organizationId === undefined || body.roleId === undefined || !body.password) {
        set.status = 400;
        return buildError("INVALID_REQUEST", "organizationId, roleId, and password are required");
      }

      if (authUser.role === "org_admin" && body.organizationId !== authUser.organizationId) {
        set.status = 403;
        return buildError("FORBIDDEN", "Cannot create users outside your organization");
      }

      const targetOrganizationId = authUser.role === "org_admin" ? authUser.organizationId : body.organizationId;
      const targetRole = await getRoleName(body.roleId);
      if (authUser.role === "org_admin" && targetRole === "global_admin") {
        set.status = 403;
        return buildError("FORBIDDEN", "Cannot create global admins");
      }

      const statusRows = await db.execute(sql`SELECT id FROM user_statuses WHERE name = 'active'`);
      const statusId = (statusRows[0] as unknown as { id: number }[])[0]?.id;
      const now = nowUtc();
      const passwordHash = await hashPassword(body.password);
      try {
        await db.execute(
          sql`INSERT INTO users (username, password_hash, organization_id, role_id, status_id, created_at_utc, updated_at_utc) VALUES (${body.username}, ${passwordHash}, ${targetOrganizationId}, ${body.roleId}, ${statusId}, ${now}, ${now})`
        );
      } catch (error) {
        if (isDuplicateEntryError(error)) {
          set.status = 409;
          return buildError("CONFLICT", "Username already exists");
        }
        throw error;
      }

      const created = await db.execute(sql`SELECT id FROM users WHERE username = ${body.username}`);
      const createdId = (created[0] as unknown as { id: number }[])[0].id;

      await logAudit({
        organizationId: targetOrganizationId,
        userId: authUser.id,
        actionCode: "USER_CREATE",
        entityName: "user",
        entityId: createdId,
        metadata: { username: body.username },
        createdAtUtc: now
      });
      set.status = 201;
      return { id: createdId };
    },
    {
      body: t.Object({
        username: t.String({ minLength: 2 }),
        password: t.String({ minLength: 12 }),
        organizationId: t.Number(),
        roleId: t.Number()
      }),
      response: { 201: IdResponse, 400: ErrorResponse, 409: ErrorResponse, ...authErrors }
    }
  )
  .put(
    "/:id",
    async (context) => {
      const { params, body, authUser, _authError, set } = context as unknown as ProtectedContext<Record<string, unknown>, UserBody, UserParams>;
      if (!authUser) { set.status = 401; return _authError; }
      const roleError = requireRole(["global_admin", "org_admin"])(authUser);
      if (roleError) { set.status = roleError.status; return roleError.error; }
      const userId = Number.parseInt(params.id, 10);
      if (Number.isNaN(userId)) { set.status = 400; return buildError("INVALID_REQUEST", "Invalid user id"); }

      const target = await loadTargetUser(userId);
      if (!target) {
        // org_admins get 403 rather than 404 so they can't probe other orgs' ids.
        set.status = authUser.role === "org_admin" ? 403 : 404;
        return authUser.role === "org_admin"
          ? buildError("FORBIDDEN", "Cannot manage users outside your organization")
          : buildError("NOT_FOUND", "User not found");
      }
      // Covers every field below, including password, role and status changes.
      const manageError = checkUserManagement(authUser, target);
      if (manageError) { set.status = manageError.status; return manageError.error; }

      const targetOrganizationId = body.organizationId ?? target.organization_id;

      if (authUser.role === "org_admin" && body.organizationId !== undefined) {
        set.status = 403;
        return buildError("FORBIDDEN", "Organization changes not allowed");
      }
      if (body.roleId) {
        const targetRole = await getRoleName(body.roleId);
        if (authUser.role === "org_admin" && targetRole === "global_admin") {
          set.status = 403;
          return buildError("FORBIDDEN", "Cannot assign global admin");
        }
      }

      const updates: string[] = [];
      const values: QueryValue[] = [];
      if (body.username) { updates.push("username = ?"); values.push(body.username); }
      let passwordChanged = false;
      if (body.password) {
        const passwordHash = await hashPassword(body.password);
        updates.push("password_hash = ?");
        values.push(passwordHash);
        passwordChanged = true;
      }
      if (body.organizationId !== undefined) { updates.push("organization_id = ?"); values.push(body.organizationId); }
      if (body.roleId !== undefined) { updates.push("role_id = ?"); values.push(body.roleId); }
      if (body.statusId !== undefined) { updates.push("status_id = ?"); values.push(body.statusId); }
      if (updates.length === 0) { set.status = 400; return buildError("INVALID_REQUEST", "No updates provided"); }
      updates.push("updated_at_utc = ?");
      values.push(nowUtc());
      values.push(userId);
      try {
        await query(`UPDATE users SET ${updates.join(", ")} WHERE id = ?`, values);
      } catch (error) {
        if (isDuplicateEntryError(error)) {
          set.status = 409;
          return buildError("CONFLICT", "Username already exists");
        }
        throw error;
      }
      if (passwordChanged) {
        await revokeSessionsForUser(userId);
      }

      await logAudit({
        organizationId: targetOrganizationId,
        userId: authUser.id,
        actionCode: "USER_UPDATE",
        entityName: "user",
        entityId: userId,
        metadata: body as Record<string, unknown>,
        createdAtUtc: nowUtc()
      });
      return { ok: true };
    },
    {
      body: t.Object({
        username: t.Optional(t.String({ minLength: 2 })),
        password: t.Optional(t.String({ minLength: 12 })),
        organizationId: t.Optional(t.Number()),
        roleId: t.Optional(t.Number()),
        statusId: t.Optional(t.Number())
      }),
      response: { 200: OkResponse, 400: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse, ...authErrors }
    }
  )
  .post("/:id/archive", async (context) => {
    const { params, authUser, _authError, set } = context as unknown as ProtectedContext<Record<string, unknown>, unknown, UserParams>;
    if (!authUser) { set.status = 401; return _authError; }
    const roleError = requireRole(["global_admin", "org_admin"])(authUser);
    if (roleError) { set.status = roleError.status; return roleError.error; }
    const userId = Number.parseInt(params.id, 10);
    if (Number.isNaN(userId)) { set.status = 400; return buildError("INVALID_REQUEST", "Invalid user id"); }

    const target = await loadTargetUser(userId);
    if (!target) { set.status = 404; return buildError("NOT_FOUND", "User not found"); }
    const manageError = checkUserManagement(authUser, target);
    if (manageError) { set.status = manageError.status; return manageError.error; }
    const targetOrganizationId = target.organization_id;
    const statusRows = await db.execute(sql`SELECT id FROM user_statuses WHERE name = 'archived'`);
    const statusId = (statusRows[0] as unknown as { id: number }[])[0]?.id;
    const now = nowUtc();
    await db.execute(sql`UPDATE users SET status_id = ${statusId}, updated_at_utc = ${now} WHERE id = ${userId}`);
    await logAudit({
      organizationId: targetOrganizationId,
      userId: authUser.id,
      actionCode: "USER_ARCHIVE",
      entityName: "user",
      entityId: userId,
      metadata: {},
      createdAtUtc: now
    });
    return { ok: true };
  }, { response: { 200: OkResponse, 400: ErrorResponse, 404: ErrorResponse, ...authErrors } })
  .post("/:id/unarchive", async (context) => {
    const { params, authUser, _authError, set } = context as unknown as ProtectedContext<Record<string, unknown>, unknown, UserParams>;
    if (!authUser) { set.status = 401; return _authError; }
    const roleError = requireRole(["global_admin", "org_admin"])(authUser);
    if (roleError) { set.status = roleError.status; return roleError.error; }
    const userId = Number.parseInt(params.id, 10);
    if (Number.isNaN(userId)) { set.status = 400; return buildError("INVALID_REQUEST", "Invalid user id"); }

    const target = await loadTargetUser(userId);
    if (!target) { set.status = 404; return buildError("NOT_FOUND", "User not found"); }
    const manageError = checkUserManagement(authUser, target);
    if (manageError) { set.status = manageError.status; return manageError.error; }
    const targetOrganizationId = target.organization_id;
    const statusRows = await db.execute(sql`SELECT id FROM user_statuses WHERE name = 'active'`);
    const statusId = (statusRows[0] as unknown as { id: number }[])[0]?.id;
    const now = nowUtc();
    await db.execute(sql`UPDATE users SET status_id = ${statusId}, updated_at_utc = ${now} WHERE id = ${userId}`);
    await logAudit({
      organizationId: targetOrganizationId,
      userId: authUser.id,
      actionCode: "USER_UNARCHIVE",
      entityName: "user",
      entityId: userId,
      metadata: {},
      createdAtUtc: now
    });
    return { ok: true };
  }, { response: { 200: OkResponse, 400: ErrorResponse, 404: ErrorResponse, ...authErrors } });
