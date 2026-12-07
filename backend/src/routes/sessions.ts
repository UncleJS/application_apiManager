// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { Elysia } from "elysia";
import { checkUserManagement, type TargetUser } from "../authz";
import { buildError } from "../utils/errors";
import { revokeSession } from "../sessions";
import { logSecurityEvent } from "../logging";
import { requireRole } from "../middleware/requireRole";
import { query as dbQuery, type QueryValue } from "../db/index";
import { serializeUtcFields } from "../utils/datetime";
import { resolveListLimit } from "../utils/listLimit";
import type { ProtectedContext } from "../types/http";
import { SessionList, OkResponse, ErrorResponse, authErrors } from "../schemas/responses";

type SessionsQuery = {
  userId?: string;
  orgId?: string;
  limit?: string;
};

type SessionParams = {
  id: string;
};

type SessionRow = {
  id: number | string;
  user_id: number | string;
  username: string;
  organization_id: number | string;
  organization_name: string;
  role: string;
  created_at_utc: string;
  last_activity_utc: string;
  expires_at_utc: string;
  revoked_at_utc: string | null;
  user_agent: string | null;
  client_ip: string | null;
};

export const sessionsPlugin = new Elysia({ prefix: "/sessions" })
  .get("/", async (context) => {
    const { query, authUser, _authError, set } = context as unknown as ProtectedContext<SessionsQuery>;
    if (!authUser) { set.status = 401; return _authError; }
    const roleError = requireRole(["global_admin", "org_admin"])(authUser);
    if (roleError) { set.status = roleError.status; return roleError.error; }
    const userIdRaw = query?.userId;
    const orgIdRaw = query?.orgId;
    const userId = userIdRaw ? Number.parseInt(userIdRaw, 10) : null;
    const orgId = orgIdRaw ? Number.parseInt(orgIdRaw, 10) : null;
    if (userIdRaw && Number.isNaN(userId)) { set.status = 400; return buildError("INVALID_REQUEST", "Invalid userId"); }
    if (orgIdRaw && Number.isNaN(orgId)) { set.status = 400; return buildError("INVALID_REQUEST", "Invalid orgId"); }

    const conditions: string[] = ["1=1"];
    const params: QueryValue[] = [];
    if (authUser.role !== "global_admin") {
      // org_admins see the sessions they may manage (see authz.ts): plain users
      // in their org, and their own. Allow-list on the role so an unexpected
      // role name stays hidden.
      conditions.push("u.organization_id = ?");
      params.push(authUser.organizationId);
      conditions.push("(r.name = 'user' OR s.user_id = ?)");
      params.push(authUser.id);
    } else if (orgId) {
      conditions.push("u.organization_id = ?");
      params.push(orgId);
    }
    if (userId) {
      conditions.push("s.user_id = ?");
      params.push(userId);
    }

    const limit = resolveListLimit(query?.limit);
    const where = conditions.join(" AND ");
    const rows = await dbQuery<SessionRow[]>(
      `SELECT s.id, s.user_id, u.username, u.organization_id, o.name as organization_name, r.name as role, s.created_UTC AS created_at_utc, s.last_activity_UTC AS last_activity_utc, s.expires_UTC AS expires_at_utc, s.revoked_UTC AS revoked_at_utc, s.user_agent, s.client_ip
       FROM sessions s
       JOIN users u ON s.user_id = u.id
       JOIN organizations o ON u.organization_id = o.id
       JOIN roles r ON u.role_id = r.id
       WHERE ${where}
       ORDER BY s.last_activity_UTC DESC
       LIMIT ?`,
      [...params, limit]
    );

    const items = rows.map((row: SessionRow) => ({
      ...row,
      id: Number(row.id),
      user_id: Number(row.user_id),
      organization_id: Number(row.organization_id)
    }));

    return serializeUtcFields({ items });
  }, { response: { 200: SessionList, 400: ErrorResponse, ...authErrors } })
  .post("/:id/revoke", async (context) => {
    const { params, authUser, _authError, set } = context as unknown as ProtectedContext<Record<string, unknown>, unknown, SessionParams>;
    if (!authUser) { set.status = 401; return _authError; }
    const roleError = requireRole(["global_admin", "org_admin"])(authUser);
    if (roleError) { set.status = roleError.status; return roleError.error; }
    const sessionId = Number.parseInt(params.id, 10);
    if (Number.isNaN(sessionId)) { set.status = 400; return buildError("INVALID_REQUEST", "Invalid session id"); }

    const data = await dbQuery<TargetUser[]>(
      "SELECT u.id, u.organization_id, r.name AS role FROM sessions s JOIN users u ON s.user_id = u.id JOIN roles r ON u.role_id = r.id WHERE s.id = ?",
      [sessionId]
    );

    if (!data || data.length === 0) { set.status = 404; return buildError("NOT_FOUND", "Session not found"); }

    // Same rule as editing the session's owner: an org_admin can't log out a
    // global_admin or a peer org_admin.
    const manageError = checkUserManagement(authUser, data[0]);
    if (manageError) { set.status = manageError.status; return manageError.error; }

    await revokeSession(sessionId);
    await logSecurityEvent({
      organizationId: data[0].organization_id,
      userId: authUser.id,
      actionCode: "SESSION_REVOKE",
      entityName: "session",
      entityId: sessionId,
      metadata: { sessionId, sessionUserId: data[0].id }
    });
    return { ok: true };
  }, { response: { 200: OkResponse, 400: ErrorResponse, 404: ErrorResponse, ...authErrors } });
