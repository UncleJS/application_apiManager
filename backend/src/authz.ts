// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { query } from "./db/index";
import { buildError } from "./utils/errors";
import { normalizeRole, type AuthUser } from "./middleware/authenticate";

/**
 * Who may act on which user account.
 *
 * - global_admin: any user.
 * - org_admin: plain users in their own organization, and their own account.
 *   Never a global_admin, never another org_admin (peer), never another org.
 * - user: nobody (the admin routes already reject plain users).
 *
 * "Act on" covers every write that targets a user: edit (including password,
 * role and status changes), archive/unarchive, session revoke, API permission
 * assign/unassign, and user access windows.
 */

export type TargetUser = {
  id: number;
  organization_id: number;
  role: string;
};

export type AuthzError = { status: number; error: ReturnType<typeof buildError> };

export function checkUserManagement(actor: AuthUser, target: TargetUser): AuthzError | null {
  if (actor.role === "global_admin") {
    return null;
  }
  if (actor.role !== "org_admin") {
    return { status: 403, error: buildError("FORBIDDEN", "Insufficient permissions") };
  }
  if (Number(target.organization_id) !== Number(actor.organizationId)) {
    return { status: 403, error: buildError("FORBIDDEN", "Cannot manage users outside your organization") };
  }
  const targetRole = normalizeRole(target.role);
  if (targetRole === "global_admin") {
    return { status: 403, error: buildError("FORBIDDEN", "Cannot manage a global admin") };
  }
  if (targetRole === "org_admin" && Number(target.id) !== Number(actor.id)) {
    return { status: 403, error: buildError("FORBIDDEN", "Cannot manage another org admin") };
  }
  return null;
}

/**
 * Which role an actor may give a user (on create, or by changing roleId).
 * `roleName` is null when the role id does not exist. An org_admin may hand out
 * only the plain `user` role; `currentRole` lets an org_admin resubmit their own
 * unchanged role (a no-op, not a promotion).
 */
export function checkRoleAssignment(
  actor: AuthUser,
  roleName: string | null,
  currentRole?: string
): AuthzError | null {
  if (roleName === null) {
    return { status: 400, error: buildError("INVALID_REQUEST", "Unknown role") };
  }
  if (actor.role === "global_admin") {
    return null;
  }
  const role = normalizeRole(roleName);
  if (role === "user") {
    return null;
  }
  if (currentRole !== undefined && normalizeRole(currentRole) === role) {
    return null;
  }
  return {
    status: 403,
    error: buildError("FORBIDDEN", role === "global_admin" ? "Cannot assign global admin" : "Org admins can only assign the user role")
  };
}

export async function loadTargetUser(userId: number): Promise<TargetUser | null> {
  const rows = await query<TargetUser[]>(
    "SELECT u.id, u.organization_id, r.name AS role FROM users u JOIN roles r ON u.role_id = r.id WHERE u.id = ?",
    [userId]
  );
  return rows?.[0] ?? null;
}
