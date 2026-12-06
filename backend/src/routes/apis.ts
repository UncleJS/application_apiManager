// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { Elysia, t } from "elysia";
import { db, pool } from "../db/client";
import type { PoolConnection, ResultSetHeader } from "mysql2/promise";
import { sql } from "drizzle-orm";
import { buildError } from "../utils/errors";
import { logAudit } from "../logging";
import { nowUtc } from "../utils/datetime";
import { serializeUtcFields } from "../utils/datetime";
import { requireRole } from "../middleware/requireRole";
import { assertSafeTargetUrl } from "../utils/network";
import { query, type QueryValue } from "../db/index";
import { resolveListLimit } from "../utils/listLimit";
import { hasCrossOrgConflict, type BasePathOwner } from "../basePath";
import type { ProtectedContext } from "../types/http";
import { ApiList, OkResponse, IdResponse, ErrorResponse, authErrors } from "../schemas/responses";

const RESERVED_BASE_PATHS = [
  "/auth",
  "/orgs",
  "/users",
  "/apis",
  "/permissions",
  "/windows",
  "/reports",
  "/sessions",
  "/lookups",
  "/docs",
  "/openapi.json",
  "/healthz",
  "/readyz",
  "/login"
];

type CreateApiBody = {
  organizationId: number;
  name: string;
  basePath: string;
  targetUrl: string;
  isPublic: boolean;
  isEnabled?: boolean;
  alwaysOn?: boolean;
};

type UpdateApiBody = {
  name?: string;
  organizationId?: number;
  basePath?: string;
  targetUrl?: string;
  isPublic?: boolean;
  isEnabled?: boolean;
  alwaysOn?: boolean;
};

type ApiParams = {
  id: string;
};

async function getApiOrganizationId(apiId: number): Promise<number | null> {
  const rows = await db.execute(sql`SELECT organization_id FROM api_definitions WHERE id = ${apiId}`);
  const data = rows[0] as unknown as { organization_id: number }[];
  return data[0]?.organization_id ?? null;
}

async function getApiOwnership(apiId: number): Promise<{ organization_id: number; base_path: string } | null> {
  const rows = await query<{ organization_id: number; base_path: string }[]>(
    "SELECT organization_id, base_path FROM api_definitions WHERE id = ?",
    [apiId]
  );
  return rows?.[0] ?? null;
}

// One message for every ownership conflict, so a 409 never reveals which base
// paths other organizations use.
const BASE_PATH_CONFLICT_MESSAGE = "Base path conflicts with an existing API";

/**
 * Named MariaDB lock that serialises every "check ownership, then write
 * base_path / organization_id" sequence, so two concurrent requests can't both
 * pass the check and then create an overlap. GET_LOCK is held by the
 * connection, so the check and the write run on that same connection.
 */
const BASE_PATH_LOCK = "api_base_path";
const BASE_PATH_LOCK_TIMEOUT_SECONDS = 5;

class BasePathLockTimeout extends Error {}

type Executor = Pick<PoolConnection, "execute">;

async function withBasePathLock<T>(fn: (conn: Executor) => Promise<T>): Promise<T> {
  const conn = await pool.getConnection();
  let locked = false;
  try {
    const [rows] = await conn.execute("SELECT GET_LOCK(?, ?) AS acquired", [BASE_PATH_LOCK, BASE_PATH_LOCK_TIMEOUT_SECONDS]);
    locked = Number((rows as { acquired: number | null }[])[0]?.acquired) === 1;
    if (!locked) {
      throw new BasePathLockTimeout("Timed out waiting for the base path lock");
    }
    return await fn(conn);
  } finally {
    let releaseFailed = false;
    if (locked) {
      try {
        await conn.execute("SELECT RELEASE_LOCK(?)", [BASE_PATH_LOCK]);
      } catch {
        releaseFailed = true;
      }
    }
    // A connection whose lock could not be released is destroyed, not pooled:
    // closing the session frees the lock.
    if (releaseFailed) conn.destroy();
    else conn.release();
  }
}

/**
 * True when `basePath` for `organizationId` would equal, contain or sit inside a
 * base path owned by another organization (archived APIs included). See
 * basePath.ts for the rules. The API table is small (admin-managed), so other
 * orgs' paths are loaded and compared in code rather than with SQL LIKE.
 * Call it inside withBasePathLock, on the lock's connection.
 */
async function basePathConflicts(
  conn: Executor,
  basePath: string,
  organizationId: number,
  excludeApiId?: number
): Promise<boolean> {
  const [rows] = await conn.execute(
    "SELECT id, organization_id, base_path FROM api_definitions WHERE organization_id <> ?",
    [organizationId]
  );
  return hasCrossOrgConflict(basePath, organizationId, (rows as BasePathOwner[]) ?? [], excludeApiId);
}

/** Maps lock timeouts and duplicate keys to responses; rethrows anything else. */
function basePathWriteError(error: unknown, set: { status?: number | string }) {
  if (error instanceof BasePathLockTimeout) {
    set.status = 503;
    return buildError("BUSY", "Another API change is in progress; retry");
  }
  if (isDuplicateEntryError(error)) {
    set.status = 409;
    return buildError("CONFLICT", BASE_PATH_CONFLICT_MESSAGE);
  }
  throw error;
}

// Columns every caller may see. target_url is added for admins only: a plain
// user can call an API through the gateway but must not learn its upstream.
const API_PUBLIC_COLUMNS =
  "a.id, a.organization_id, a.name, a.base_path, a.is_public, a.is_enabled, a.always_on, a.created_UTC AS created_at_utc, a.updated_UTC AS updated_at_utc, o.name as organization_name";
const API_ADMIN_COLUMNS = `${API_PUBLIC_COLUMNS}, a.target_url`;

function isDuplicateEntryError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ER_DUP_ENTRY";
}

function validateBasePath(basePath: string): string | null {
  if (!basePath.startsWith("/") || basePath.startsWith("//")) {
    return "Base path must start with a single /";
  }

  if (basePath === "/") {
    return "Base path / is not allowed";
  }

  if (basePath.includes("\\") || basePath.includes("//")) {
    return "Base path contains forbidden characters";
  }

  let decoded = basePath;
  try {
    decoded = decodeURIComponent(basePath);
  } catch {
    return "Base path is not valid";
  }

  if (decoded.includes("..") || decoded.includes("\\") || decoded.includes("//")) {
    return "Base path contains forbidden characters";
  }

  if (!/^\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/.test(basePath)) {
    return "Base path contains unsupported characters";
  }

  if (RESERVED_BASE_PATHS.some((reserved) => basePath === reserved || basePath.startsWith(`${reserved}/`))) {
    return "Base path overlaps with a reserved internal route";
  }

  return null;
}

export const apisPlugin = new Elysia({ prefix: "/apis" })
  .get("/", async (context) => {
    const { authUser, _authError, set } = context as unknown as ProtectedContext;
    if (!authUser) { set.status = 401; return _authError; }
    const limit = resolveListLimit((context as unknown as ProtectedContext<{ limit?: string }>).query?.limit);
    if (authUser.role === "global_admin") {
      const rows = await query(
        `SELECT ${API_ADMIN_COLUMNS} FROM api_definitions a JOIN organizations o ON a.organization_id = o.id ORDER BY a.id ASC LIMIT ?`,
        [limit]
      );
      return serializeUtcFields({ items: rows });
    }
    if (authUser.role === "org_admin") {
      const rows = await query(
        `SELECT ${API_ADMIN_COLUMNS} FROM api_definitions a JOIN organizations o ON a.organization_id = o.id WHERE a.organization_id = ? ORDER BY a.id ASC LIMIT ?`,
        [authUser.organizationId, limit]
      );
      return serializeUtcFields({ items: rows });
    }
    // Plain users: only their org's public APIs and the ones assigned to them,
    // and never the upstream target_url.
    const rows = await query(
      `SELECT DISTINCT ${API_PUBLIC_COLUMNS} FROM api_definitions a JOIN organizations o ON a.organization_id = o.id LEFT JOIN user_api_permissions p ON a.id = p.api_id AND p.user_id = ? WHERE a.organization_id = ? AND (a.is_public = 1 OR p.user_id IS NOT NULL) ORDER BY a.id ASC LIMIT ?`,
      [authUser.id, authUser.organizationId, limit]
    );
    return serializeUtcFields({ items: rows });
  }, { response: { 200: ApiList, ...authErrors } })
  .post(
    "/",
    async (context) => {
      const { body, authUser, _authError, set } = context as unknown as ProtectedContext<Record<string, unknown>, CreateApiBody>;
      if (!authUser) { set.status = 401; return _authError; }
      const roleError = requireRole(["global_admin", "org_admin"])(authUser);
      if (roleError) { set.status = roleError.status; return roleError.error; }
      if (authUser.role === "org_admin" && body.organizationId !== authUser.organizationId) {
        set.status = 403;
        return buildError("FORBIDDEN", "Cannot create APIs outside your organization");
      }
      const basePathError = validateBasePath(body.basePath);
      if (basePathError) {
        set.status = 400;
        return buildError("INVALID_REQUEST", basePathError);
      }
      // Target check (DNS) runs before taking the lock, so the lock is held briefly.
      const safeTarget = await assertSafeTargetUrl(body.targetUrl);
      if (!safeTarget.ok) {
        set.status = 400;
        return buildError("INVALID_REQUEST", safeTarget.message);
      }
      const now = nowUtc();
      let createdId: number | null;
      try {
        // Ownership check and INSERT under one lock, on one connection.
        createdId = await withBasePathLock(async (conn) => {
          if (await basePathConflicts(conn, body.basePath, body.organizationId)) {
            return null;
          }
          const [result] = await conn.execute(
            "INSERT INTO api_definitions (organization_id, name, base_path, target_url, is_public, is_enabled, always_on, created_UTC, updated_UTC) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [body.organizationId, body.name, body.basePath, body.targetUrl, body.isPublic ? 1 : 0, body.isEnabled === false ? 0 : 1, body.alwaysOn ? 1 : 0, now, now]
          );
          return Number((result as ResultSetHeader).insertId);
        });
      } catch (error) {
        return basePathWriteError(error, set);
      }
      if (createdId === null) {
        set.status = 409;
        return buildError("CONFLICT", BASE_PATH_CONFLICT_MESSAGE);
      }
      await logAudit({
        organizationId: body.organizationId,
        userId: authUser.id,
        actionCode: "API_CREATE",
        entityName: "api",
        entityId: createdId,
        metadata: { name: body.name },
        createdAtUtc: now
      });
      set.status = 201;
      return { id: createdId };
    },
    {
      body: t.Object({
        organizationId: t.Integer({ minimum: 1 }),
        name: t.String({ minLength: 2, maxLength: 120 }),
        basePath: t.String({ minLength: 2, maxLength: 200 }),
        targetUrl: t.String({ format: "uri", maxLength: 500 }),
        isPublic: t.Boolean(),
        isEnabled: t.Optional(t.Boolean()),
        alwaysOn: t.Optional(t.Boolean())
      }),
      response: { 201: IdResponse, 400: ErrorResponse, 409: ErrorResponse, 503: ErrorResponse, ...authErrors }
    }
  )
  .put(
    "/:id",
    async (context) => {
      const { params, body, authUser, _authError, set } = context as unknown as ProtectedContext<Record<string, unknown>, UpdateApiBody, ApiParams>;
      if (!authUser) { set.status = 401; return _authError; }
      const roleError = requireRole(["global_admin", "org_admin"])(authUser);
      if (roleError) { set.status = roleError.status; return roleError.error; }
      const apiId = Number.parseInt(params.id, 10);
      if (Number.isNaN(apiId)) { set.status = 400; return buildError("INVALID_REQUEST", "Invalid API id"); }

      const current = await getApiOwnership(apiId);
      if (!current) {
        set.status = 404;
        return buildError("NOT_FOUND", "API not found");
      }
      const targetOrgId = Number(current.organization_id);

      if (authUser.role === "org_admin" && targetOrgId !== authUser.organizationId) {
        set.status = 403;
        return buildError("FORBIDDEN", "Cannot edit APIs outside your organization");
      }

      if (authUser.role === "org_admin" && body.organizationId !== undefined && body.organizationId !== authUser.organizationId) {
        set.status = 403;
        return buildError("FORBIDDEN", "Cannot move APIs outside your organization");
      }

      if (body.basePath !== undefined) {
        const basePathError = validateBasePath(body.basePath);
        if (basePathError) {
          set.status = 400;
          return buildError("INVALID_REQUEST", basePathError);
        }
      }

      // Ownership is re-checked only when the path or the owning org actually
      // changes, so an API caught in an overlap that predates the check can still
      // be edited (name, target, flags) by its owner.
      const pathChanged = body.basePath !== undefined && body.basePath !== current.base_path;
      const orgChanged = body.organizationId !== undefined && body.organizationId !== targetOrgId;
      const effectivePath = body.basePath ?? current.base_path;
      const effectiveOrgId = body.organizationId ?? targetOrgId;

      if (body.targetUrl !== undefined) {
        const safeTarget = await assertSafeTargetUrl(body.targetUrl);
        if (!safeTarget.ok) {
          set.status = 400;
          return buildError("INVALID_REQUEST", safeTarget.message);
        }
      }

      const updates: string[] = [];
      const values: QueryValue[] = [];
      if (body.name) { updates.push("name = ?"); values.push(body.name); }
      if (body.basePath) { updates.push("base_path = ?"); values.push(body.basePath); }
      if (body.targetUrl) { updates.push("target_url = ?"); values.push(body.targetUrl); }
      if (body.isPublic !== undefined) { updates.push("is_public = ?"); values.push(body.isPublic ? 1 : 0); }
      if (body.isEnabled !== undefined) { updates.push("is_enabled = ?"); values.push(body.isEnabled ? 1 : 0); }
      if (body.alwaysOn !== undefined) { updates.push("always_on = ?"); values.push(body.alwaysOn ? 1 : 0); }
      if (body.organizationId !== undefined) { updates.push("organization_id = ?"); values.push(body.organizationId); }
      if (updates.length === 0) { set.status = 400; return buildError("INVALID_REQUEST", "No updates provided"); }
      updates.push("updated_UTC = ?");
      values.push(nowUtc());
      values.push(apiId);
      const updateSql = `UPDATE api_definitions SET ${updates.join(", ")} WHERE id = ?`;
      try {
        if (pathChanged || orgChanged) {
          // Ownership check and UPDATE under one lock, on one connection.
          const updated = await withBasePathLock(async (conn) => {
            if (await basePathConflicts(conn, effectivePath, effectiveOrgId, apiId)) {
              return false;
            }
            await conn.execute(updateSql, values);
            return true;
          });
          if (!updated) {
            set.status = 409;
            return buildError("CONFLICT", BASE_PATH_CONFLICT_MESSAGE);
          }
        } else {
          await query(updateSql, values);
        }
      } catch (error) {
        return basePathWriteError(error, set);
      }

      await logAudit({
        organizationId: body.organizationId ?? targetOrgId,
        userId: authUser.id,
        actionCode: "API_UPDATE",
        entityName: "api",
        entityId: apiId,
        metadata: body as Record<string, unknown>,
        createdAtUtc: nowUtc()
      });
      return { ok: true };
    },
    {
      body: t.Object({
        name: t.Optional(t.String({ minLength: 2, maxLength: 120 })),
        basePath: t.Optional(t.String({ minLength: 2, maxLength: 200 })),
        targetUrl: t.Optional(t.String({ format: "uri", maxLength: 500 })),
        isPublic: t.Optional(t.Boolean()),
        isEnabled: t.Optional(t.Boolean()),
        alwaysOn: t.Optional(t.Boolean()),
        organizationId: t.Optional(t.Integer({ minimum: 1 }))
      }),
      response: { 200: OkResponse, 400: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse, 503: ErrorResponse, ...authErrors }
    }
  )
  .post("/:id/archive", async (context) => {
    const { params, authUser, _authError, set } = context as unknown as ProtectedContext<Record<string, unknown>, unknown, ApiParams>;
    if (!authUser) { set.status = 401; return _authError; }
    const roleError = requireRole(["global_admin", "org_admin"])(authUser);
    if (roleError) { set.status = roleError.status; return roleError.error; }
    const apiId = Number.parseInt(params.id, 10);
    if (Number.isNaN(apiId)) { set.status = 400; return buildError("INVALID_REQUEST", "Invalid API id"); }
    const targetOrgId = await getApiOrganizationId(apiId);
    if (!targetOrgId) { set.status = 404; return buildError("NOT_FOUND", "API not found"); }
    if (authUser.role === "org_admin" && targetOrgId !== authUser.organizationId) {
      set.status = 403;
      return buildError("FORBIDDEN", "Cannot archive APIs outside your organization");
    }
    const now = nowUtc();
    await db.execute(sql`UPDATE api_definitions SET is_enabled = 0, updated_UTC = ${now} WHERE id = ${apiId}`);
    await logAudit({
      organizationId: targetOrgId,
      userId: authUser.id,
      actionCode: "API_ARCHIVE",
      entityName: "api",
      entityId: apiId,
      metadata: {},
      createdAtUtc: now
    });
    return { ok: true };
  }, { response: { 200: OkResponse, 400: ErrorResponse, 404: ErrorResponse, ...authErrors } })
  .post("/:id/unarchive", async (context) => {
    const { params, authUser, _authError, set } = context as unknown as ProtectedContext<Record<string, unknown>, unknown, ApiParams>;
    if (!authUser) { set.status = 401; return _authError; }
    const roleError = requireRole(["global_admin", "org_admin"])(authUser);
    if (roleError) { set.status = roleError.status; return roleError.error; }
    const apiId = Number.parseInt(params.id, 10);
    if (Number.isNaN(apiId)) { set.status = 400; return buildError("INVALID_REQUEST", "Invalid API id"); }
    const targetOrgId = await getApiOrganizationId(apiId);
    if (!targetOrgId) { set.status = 404; return buildError("NOT_FOUND", "API not found"); }
    if (authUser.role === "org_admin" && targetOrgId !== authUser.organizationId) {
      set.status = 403;
      return buildError("FORBIDDEN", "Cannot unarchive APIs outside your organization");
    }
    const now = nowUtc();
    await db.execute(sql`UPDATE api_definitions SET is_enabled = 1, updated_UTC = ${now} WHERE id = ${apiId}`);
    await logAudit({
      organizationId: targetOrgId,
      userId: authUser.id,
      actionCode: "API_UNARCHIVE",
      entityName: "api",
      entityId: apiId,
      metadata: {},
      createdAtUtc: now
    });
    return { ok: true };
  }, { response: { 200: OkResponse, 400: ErrorResponse, 404: ErrorResponse, ...authErrors } });
