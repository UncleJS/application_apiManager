// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { Elysia, t } from "elysia";
import { db } from "../db/client";
import { sql } from "drizzle-orm";
import { hashPassword, MAX_PASSWORD_BYTES, MIN_PASSWORD_LENGTH, passwordTooLong } from "../auth";
import { normalizeRole } from "../middleware/authenticate";
import { revokeSessionsForUser } from "../sessions";
import { revokeGatewayTokensForUser } from "../gatewayTokens";
import { resolveListLimit } from "../utils/listLimit";
import { buildError } from "../utils/errors";
import { logAudit } from "../logging";
import { auditChanges, splitOrgMoveChanges } from "../utils/audit";
import { isDuplicateEntryError } from "../db/errors";
import { nowUtc } from "../utils/datetime";
import { serializeUtcFields } from "../utils/datetime";
import { requireRole } from "../middleware/requireRole";
import { TransactionRefused, withTransaction, type Query, type QueryValue } from "../db/index";
import { checkRoleAssignment, checkUserManagement, loadTargetUser } from "../authz";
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

async function getRoleName(roleId: number): Promise<string | null> {
  const rows = await db.execute(sql`SELECT name FROM roles WHERE id = ${roleId}`);
  const data = rows[0] as unknown as { name: string }[];
  return data?.[0]?.name ?? null;
}

async function getStatusName(statusId: number): Promise<string | null> {
  const rows = await db.execute(sql`SELECT name FROM user_statuses WHERE id = ${statusId}`);
  const data = rows[0] as unknown as { name: string }[];
  return data?.[0]?.name ?? null;
}

type LockedUser = {
  username: string;
  organization_id: number | string;
  role_id: number | string;
  status_id: number | string;
  password_hash: string;
  must_change_password: number | string;
};

/**
 * Locks the users row (FOR UPDATE), like lockUserRow, and returns the columns
 * the audit needs as "before" values. Only the users row: role and status
 * names are looked up after commit. Call it first in the transaction, before
 * any plain read (see lockUserRow).
 */
async function lockUserForAudit(q: Query, userId: number): Promise<LockedUser | undefined> {
  const rows = await q<LockedUser[]>(
    "SELECT username, organization_id, role_id, status_id, password_hash, must_change_password FROM users WHERE id = ? FOR UPDATE",
    [userId]
  );
  return rows[0];
}

const RoleId = t.Integer({ minimum: 1 });
const Id = t.Integer({ minimum: 1 });
// users.username is VARCHAR(120).
const USERNAME_MAX = 120;


export const usersPlugin = new Elysia({ prefix: "/users" })
  .get("/", async (context) => {
    const { authUser, _authError, set } = context as unknown as ProtectedContext;
    if (!authUser) { set.status = 401; return _authError; }
    const roleError = requireRole(["global_admin", "org_admin"])(authUser);
    if (roleError) { set.status = roleError.status; return roleError.error; }
    const limit = resolveListLimit((context as unknown as ProtectedContext<{ limit?: string }>).query?.limit);
    const rows = await db.execute(
      sql`SELECT u.id, u.username, u.organization_id, o.name as organization_name, u.role_id, r.name as role_name, u.status_id, s.name as status_name, u.created_UTC AS created_at_utc, u.updated_UTC AS updated_at_utc FROM users u JOIN organizations o ON u.organization_id = o.id JOIN roles r ON u.role_id = r.id JOIN user_statuses s ON u.status_id = s.id WHERE ${authUser.role} = 'global_admin' OR u.organization_id = ${authUser.organizationId} ORDER BY u.id ASC LIMIT ${limit}`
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
      // org_admins create plain users only.
      const roleName = await getRoleName(body.roleId);
      const roleCheck = checkRoleAssignment(authUser, roleName);
      if (roleCheck) { set.status = roleCheck.status; return roleCheck.error; }

      const tooLong = passwordTooLong(body.password);
      if (tooLong) { set.status = 400; return buildError("PASSWORD_TOO_LONG", tooLong); }

      const statusRows = await db.execute(sql`SELECT id FROM user_statuses WHERE name = 'active'`);
      const statusId = (statusRows[0] as unknown as { id: number }[])[0]?.id;
      const now = nowUtc();
      const passwordHash = await hashPassword(body.password);
      try {
        await db.execute(
          sql`INSERT INTO users (username, password_hash, organization_id, role_id, status_id, created_UTC, updated_UTC) VALUES (${body.username}, ${passwordHash}, ${targetOrganizationId}, ${body.roleId}, ${statusId}, ${now}, ${now})`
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
        changes: auditChanges(null, {
          username: body.username,
          organizationId: targetOrganizationId,
          role: roleName,
          status: "active",
          // Not "mustChangePassword": keys containing "password" are redacted.
          forcedChange: false,
          // Redacted by auditChanges: records only that a password was set.
          password: passwordHash
        }),
        createdAtUtc: now
      });
      set.status = 201;
      return { id: createdId };
    },
    {
      body: t.Object({
        username: t.String({ minLength: 2, maxLength: USERNAME_MAX }),
        password: t.String({ minLength: MIN_PASSWORD_LENGTH, maxLength: MAX_PASSWORD_BYTES }),
        organizationId: Id,
        roleId: RoleId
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
      const newRoleName = body.roleId !== undefined ? await getRoleName(body.roleId) : null;
      if (body.roleId !== undefined) {
        // org_admins may set only the plain user role (or resubmit their own).
        const roleCheck = checkRoleAssignment(authUser, newRoleName, target.role);
        if (roleCheck) { set.status = roleCheck.status; return roleCheck.error; }
      }

      if (body.password) {
        const tooLong = passwordTooLong(body.password);
        if (tooLong) { set.status = 400; return buildError("PASSWORD_TOO_LONG", tooLong); }
      }

      // Changes that must end the user's open sessions: a new role (the session
      // would keep acting with the old one until it expired), a move to another
      // org, or archiving through the status field. The UI resubmits roleId and
      // statusId on every edit, so compare against the current values.
      let roleChanged = false;
      if (body.roleId !== undefined) {
        roleChanged = normalizeRole(newRoleName) !== normalizeRole(target.role);
      }
      const orgChanged = body.organizationId !== undefined && body.organizationId !== target.organization_id;
      let archivedByStatus = false;
      if (body.statusId !== undefined) {
        const archivedRows = await db.execute(sql`SELECT id FROM user_statuses WHERE name = 'archived'`);
        const archivedId = (archivedRows[0] as unknown as { id: number }[])[0]?.id;
        archivedByStatus = archivedId !== undefined && Number(archivedId) === body.statusId;
      }

      const updates: string[] = [];
      const values: QueryValue[] = [];
      if (body.username) { updates.push("username = ?"); values.push(body.username); }
      let passwordChanged = false;
      let newPasswordHash: string | null = null;
      if (body.password) {
        newPasswordHash = await hashPassword(body.password);
        updates.push("password_hash = ?");
        values.push(newPasswordHash);
        passwordChanged = true;
      }
      if (body.organizationId !== undefined) { updates.push("organization_id = ?"); values.push(body.organizationId); }
      if (body.roleId !== undefined) { updates.push("role_id = ?"); values.push(body.roleId); }
      if (body.statusId !== undefined) { updates.push("status_id = ?"); values.push(body.statusId); }
      if (updates.length === 0) { set.status = 400; return buildError("INVALID_REQUEST", "No updates provided"); }
      updates.push("updated_UTC = ?");
      values.push(nowUtc());
      values.push(userId);
      // Gateway API tokens end with the account (archive), its org membership,
      // or an admin password reset (the usual answer to a compromised account,
      // whose tokens may be in the attacker's hands too). A role change keeps
      // them: access is re-checked per request.
      const tokensRevoked = orgChanged || archivedByStatus || passwordChanged;
      // One transaction that first locks the users row: the update and the
      // session and token revocations commit together or not at all, and a
      // token create (which takes the same lock) either finishes first, so the
      // sweep below revokes its token, or runs after and sees the change.
      let gatewayTokensRevokedCount = 0;
      let previous: LockedUser;
      try {
        ({ previous, gatewayTokensRevokedCount } = await withTransaction(async (q) => {
          // The checks above (who may manage this user, whether the org
          // changes) used a read taken before the lock. If the user moved org
          // in between, those decisions are stale: refuse rather than apply them.
          // The locked row is also the audit's "before".
          const locked = await lockUserForAudit(q, userId);
          if (!locked) throw new TransactionRefused(404, "NOT_FOUND", "User not found");
          if (Number(locked.organization_id) !== Number(target.organization_id)) {
            throw new TransactionRefused(409, "CONFLICT", "The user was changed meanwhile. Reload and try again.");
          }
          await q(`UPDATE users SET ${updates.join(", ")} WHERE id = ?`, values);
          if (passwordChanged || roleChanged || orgChanged || archivedByStatus) {
            await revokeSessionsForUser(userId, q);
          }
          const revoked = tokensRevoked ? await revokeGatewayTokensForUser(userId, authUser.id, q) : 0;
          return { previous: locked, gatewayTokensRevokedCount: revoked };
        }));
      } catch (error) {
        if (error instanceof TransactionRefused) {
          set.status = error.status;
          return buildError(error.code, error.message);
        }
        if (isDuplicateEntryError(error)) {
          set.status = 409;
          return buildError("CONFLICT", "Username already exists");
        }
        throw error;
      }

      // Every field the request set, before (as locked) and after; unchanged
      // ones drop out. Role and status ids resolve to their names.
      const before: Record<string, unknown> = {};
      const after: Record<string, unknown> = {};
      if (body.username) { before.username = previous.username; after.username = body.username; }
      if (newPasswordHash !== null) { before.password = previous.password_hash; after.password = newPasswordHash; }
      if (body.organizationId !== undefined) { before.organizationId = Number(previous.organization_id); after.organizationId = body.organizationId; }
      if (body.roleId !== undefined) { before.role = await getRoleName(Number(previous.role_id)); after.role = newRoleName; }
      if (body.statusId !== undefined) { before.status = await getStatusName(Number(previous.status_id)); after.status = await getStatusName(body.statusId); }

      const changes = auditChanges(before, after);
      const sourceOrganizationId = Number(previous.organization_id);
      const moved = sourceOrganizationId !== Number(targetOrganizationId);
      // A move: one row for each org, each with only that org's values.
      const split = moved ? splitOrgMoveChanges(changes) : null;
      if (split) {
        await logAudit({
          organizationId: sourceOrganizationId,
          userId: authUser.id,
          actionCode: "USER_UPDATE",
          entityName: "user",
          entityId: userId,
          metadata: { movedToOrganizationId: targetOrganizationId },
          changes: split.source,
          createdAtUtc: nowUtc()
        });
      }
      await logAudit({
        organizationId: targetOrganizationId,
        userId: authUser.id,
        actionCode: "USER_UPDATE",
        entityName: "user",
        entityId: userId,
        metadata: {
          ...(body as Record<string, unknown>),
          ...(moved ? { movedFromOrganizationId: sourceOrganizationId } : {}),
          sessionsRevoked: passwordChanged || roleChanged || orgChanged || archivedByStatus,
          gatewayTokensRevoked: tokensRevoked,
          gatewayTokensRevokedCount
        },
        changes: split ? split.destination : changes,
        createdAtUtc: nowUtc()
      });
      if (gatewayTokensRevokedCount > 0) {
        await logAudit({
          organizationId: targetOrganizationId,
          userId: authUser.id,
          actionCode: "GATEWAY_TOKEN_REVOKE",
          entityName: "user",
          entityId: userId,
          metadata: {
            ownerUserId: userId,
            count: gatewayTokensRevokedCount,
            reason: archivedByStatus ? "user_archived" : orgChanged ? "org_changed" : "password_reset"
          },
          createdAtUtc: nowUtc()
        });
      }
      return { ok: true };
    },
    {
      body: t.Object({
        username: t.Optional(t.String({ minLength: 2, maxLength: USERNAME_MAX })),
        password: t.Optional(t.String({ minLength: MIN_PASSWORD_LENGTH, maxLength: MAX_PASSWORD_BYTES })),
        organizationId: t.Optional(Id),
        roleId: t.Optional(RoleId),
        statusId: t.Optional(Id)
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
    // Status, sessions and tokens change together or not at all, so a user is
    // never left archived with open tokens. The users row is locked first,
    // like PUT /:id and token create. The token revoke can lose a deadlock to
    // the token purge; withTransaction then re-runs the whole of it once.
    let gatewayTokensRevokedCount = 0;
    let previousStatusId: number;
    try {
      ({ previousStatusId, gatewayTokensRevokedCount } = await withTransaction(async (q) => {
        // The management check above used a read taken before the lock. If the
        // user moved org in between, it is stale: refuse rather than apply it.
        const locked = await lockUserForAudit(q, userId);
        if (!locked) throw new TransactionRefused(404, "NOT_FOUND", "User not found");
        if (Number(locked.organization_id) !== Number(targetOrganizationId)) {
          throw new TransactionRefused(409, "CONFLICT", "The user was changed meanwhile. Reload and try again.");
        }
        await q("UPDATE users SET status_id = ?, updated_UTC = ? WHERE id = ?", [statusId, now, userId]);
        await revokeSessionsForUser(userId, q);
        const revoked = await revokeGatewayTokensForUser(userId, authUser.id, q);
        return { previousStatusId: Number(locked.status_id), gatewayTokensRevokedCount: revoked };
      }));
    } catch (error) {
      if (error instanceof TransactionRefused) {
        set.status = error.status;
        return buildError(error.code, error.message);
      }
      throw error;
    }
    await logAudit({
      organizationId: targetOrganizationId,
      userId: authUser.id,
      actionCode: "USER_ARCHIVE",
      entityName: "user",
      entityId: userId,
      metadata: { sessionsRevoked: true, gatewayTokensRevokedCount },
      changes: auditChanges({ status: await getStatusName(previousStatusId) }, { status: "archived" }),
      createdAtUtc: now
    });
    if (gatewayTokensRevokedCount > 0) {
      await logAudit({
        organizationId: targetOrganizationId,
        userId: authUser.id,
        actionCode: "GATEWAY_TOKEN_REVOKE",
        entityName: "user",
        entityId: userId,
        metadata: { ownerUserId: userId, count: gatewayTokensRevokedCount, reason: "user_archived" },
        createdAtUtc: now
      });
    }
    return { ok: true };
  }, { response: { 200: OkResponse, 400: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse, ...authErrors } })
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
    // Locked like archive, so the audit's "before" status is the one replaced.
    let previousStatusId: number;
    try {
      previousStatusId = await withTransaction(async (q) => {
        const locked = await lockUserForAudit(q, userId);
        if (!locked) throw new TransactionRefused(404, "NOT_FOUND", "User not found");
        if (Number(locked.organization_id) !== Number(targetOrganizationId)) {
          throw new TransactionRefused(409, "CONFLICT", "The user was changed meanwhile. Reload and try again.");
        }
        await q("UPDATE users SET status_id = ?, updated_UTC = ? WHERE id = ?", [statusId, now, userId]);
        return Number(locked.status_id);
      });
    } catch (error) {
      if (error instanceof TransactionRefused) {
        set.status = error.status;
        return buildError(error.code, error.message);
      }
      throw error;
    }
    await logAudit({
      organizationId: targetOrganizationId,
      userId: authUser.id,
      actionCode: "USER_UNARCHIVE",
      entityName: "user",
      entityId: userId,
      metadata: {},
      changes: auditChanges({ status: await getStatusName(previousStatusId) }, { status: "active" }),
      createdAtUtc: now
    });
    return { ok: true };
  }, { response: { 200: OkResponse, 400: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse, ...authErrors } });
