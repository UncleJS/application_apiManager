// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { Elysia, t } from "elysia";
import { db, pool } from "../db/client";
import type { PoolConnection, ResultSetHeader } from "mysql2/promise";
import { sql } from "drizzle-orm";
import { buildError } from "../utils/errors";
import { logAudit } from "../logging";
import { isDeadlockError, isDuplicateEntryError } from "../db/errors";
import { nowUtc } from "../utils/datetime";
import { serializeUtcFields } from "../utils/datetime";
import { requireRole } from "../middleware/requireRole";
import { assertSafeTargetUrl } from "../utils/network";
import { query, TransactionRefused, withTransaction, type Query, type QueryValue } from "../db/index";
import { auditChanges, splitOrgMoveChanges, type AuditChanges } from "../utils/audit";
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
  "/tokens",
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

/** The audited columns of an API, read under a row lock. */
type ApiAuditRow = {
  organization_id: number | string;
  name: string;
  base_path: string;
  target_url: string;
  is_public: number | string | boolean;
  is_enabled: number | string | boolean;
  always_on: number | string | boolean;
};

/**
 * Locks one api_definitions row (FOR UPDATE) inside a transaction and returns
 * its audited columns; undefined when the API is gone. Call it before any
 * plain read in the transaction (see lockUserRow in db/index.ts).
 */
async function lockApiRow(q: Query, apiId: number): Promise<ApiAuditRow | undefined> {
  const rows = await q<ApiAuditRow[]>(
    "SELECT organization_id, name, base_path, target_url, is_public, is_enabled, always_on FROM api_definitions WHERE id = ? FOR UPDATE",
    [apiId]
  );
  return rows[0];
}

/** The audited fields of an API, keyed by API field name. */
function apiSnapshot(row: ApiAuditRow) {
  return {
    organizationId: Number(row.organization_id),
    name: row.name,
    basePath: row.base_path,
    targetUrl: row.target_url,
    isPublic: Number(row.is_public) === 1,
    isEnabled: Number(row.is_enabled) === 1,
    alwaysOn: Number(row.always_on) === 1
  };
}

/** Refuses a write whose pre-checks (made before the lock) no longer match the locked row. */
function assertUnchangedApi(locked: ApiAuditRow | undefined, orgId: number, basePath?: string): ApiAuditRow {
  if (!locked) throw new TransactionRefused(404, "NOT_FOUND", "API not found");
  if (Number(locked.organization_id) !== orgId || (basePath !== undefined && locked.base_path !== basePath)) {
    throw new TransactionRefused(409, "CONFLICT", "The API was changed meanwhile. Reload and try again.");
  }
  return locked;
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

/** The lock's connection: single statements, or one transaction. */
type LockConnection = {
  /** Runs one statement on the lock's connection (autocommit). */
  q: Query;
  /**
   * Runs `fn` in one transaction on the lock's connection, committed before
   * the lock is released. A deadlock re-runs `fn` once, so `fn` must have no
   * side effects outside the transaction.
   */
  transaction: <T>(fn: (q: Query) => Promise<T>) => Promise<T>;
};

async function withBasePathLock<T>(fn: (conn: LockConnection) => Promise<T>): Promise<T> {
  const conn: PoolConnection = await pool.getConnection();
  let locked = false;
  // False once a rollback failed: the session may still hold an open transaction.
  let reusable = true;
  const q: Query = async <R = unknown>(sqlText: string, params: QueryValue[] = []) => {
    const [rows] = await conn.execute(sqlText, params);
    return rows as R;
  };
  const runOnce = async <R>(txFn: (tq: Query) => Promise<R>): Promise<R> => {
    await conn.beginTransaction();
    try {
      const result = await txFn(q);
      await conn.commit();
      return result;
    } catch (error) {
      try {
        await conn.rollback();
      } catch {
        reusable = false;
      }
      throw error;
    }
  };
  const transaction = async <R>(txFn: (tq: Query) => Promise<R>): Promise<R> => {
    try {
      return await runOnce(txFn);
    } catch (error) {
      if (!reusable || !isDeadlockError(error)) throw error;
      return runOnce(txFn);
    }
  };
  try {
    const [rows] = await conn.execute("SELECT GET_LOCK(?, ?) AS acquired", [BASE_PATH_LOCK, BASE_PATH_LOCK_TIMEOUT_SECONDS]);
    locked = Number((rows as { acquired: number | null }[])[0]?.acquired) === 1;
    if (!locked) {
      throw new BasePathLockTimeout("Timed out waiting for the base path lock");
    }
    return await fn({ q, transaction });
  } finally {
    let releaseFailed = !reusable;
    if (locked && reusable) {
      try {
        await conn.execute("SELECT RELEASE_LOCK(?)", [BASE_PATH_LOCK]);
      } catch {
        releaseFailed = true;
      }
    }
    // A connection whose lock could not be released (or whose transaction
    // could not be rolled back) is destroyed, not pooled: closing the session
    // frees the lock and ends the transaction.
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
  q: Query,
  basePath: string,
  organizationId: number,
  excludeApiId?: number
): Promise<boolean> {
  const rows = await q<BasePathOwner[]>(
    "SELECT id, organization_id, base_path FROM api_definitions WHERE organization_id <> ?",
    [organizationId]
  );
  return hasCrossOrgConflict(basePath, organizationId, rows ?? [], excludeApiId);
}

/** Maps lock timeouts, refusals and duplicate keys to responses; rethrows anything else. */
function basePathWriteError(error: unknown, set: { status?: number | string }) {
  if (error instanceof TransactionRefused) {
    set.status = error.status;
    return buildError(error.code, error.message);
  }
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
        createdId = await withBasePathLock(async ({ q }) => {
          if (await basePathConflicts(q, body.basePath, body.organizationId)) {
            return null;
          }
          const result = await q<ResultSetHeader>(
            "INSERT INTO api_definitions (organization_id, name, base_path, target_url, is_public, is_enabled, always_on, created_UTC, updated_UTC) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [body.organizationId, body.name, body.basePath, body.targetUrl, body.isPublic ? 1 : 0, body.isEnabled === false ? 0 : 1, body.alwaysOn ? 1 : 0, now, now]
          );
          return Number(result.insertId);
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
        changes: auditChanges(null, {
          organizationId: body.organizationId,
          name: body.name,
          basePath: body.basePath,
          targetUrl: body.targetUrl,
          isPublic: body.isPublic,
          isEnabled: body.isEnabled !== false,
          alwaysOn: Boolean(body.alwaysOn)
        }),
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
      // Locks the row first (its values are "before"), refuses when the org or
      // path changed since the checks above, then applies the UPDATE.
      const applyUpdate = async (q: Query) => {
        const locked = assertUnchangedApi(await lockApiRow(q, apiId), targetOrgId, current.base_path);
        await q(updateSql, values);
        const before = apiSnapshot(locked);
        const after = {
          ...before,
          ...(body.name ? { name: body.name } : {}),
          ...(body.basePath ? { basePath: body.basePath } : {}),
          ...(body.targetUrl ? { targetUrl: body.targetUrl } : {}),
          ...(body.isPublic !== undefined ? { isPublic: body.isPublic } : {}),
          ...(body.isEnabled !== undefined ? { isEnabled: body.isEnabled } : {}),
          ...(body.alwaysOn !== undefined ? { alwaysOn: body.alwaysOn } : {}),
          ...(body.organizationId !== undefined ? { organizationId: body.organizationId } : {})
        };
        return auditChanges(before, after);
      };
      let changes: AuditChanges | null;
      try {
        if (pathChanged || orgChanged) {
          // Ownership check and UPDATE under one lock, on one connection, in one
          // transaction committed before the lock is released.
          // The conflict check is a plain read, so it runs before the
          // transaction (autocommit, on the lock's connection): inside it, it
          // would fix the snapshot before the UPDATE's foreign-key lock on the
          // new org row (ER_CHECKREAD). Base paths and API orgs change only
          // under this lock, and applyUpdate refuses if this API changed.
          changes = await withBasePathLock(async (conn) =>
            (await basePathConflicts(conn.q, effectivePath, effectiveOrgId, apiId)) ? null : conn.transaction((q) => applyUpdate(q))
          );
          if (!changes) {
            set.status = 409;
            return buildError("CONFLICT", BASE_PATH_CONFLICT_MESSAGE);
          }
        } else {
          changes = await withTransaction((q) => applyUpdate(q));
        }
      } catch (error) {
        return basePathWriteError(error, set);
      }

      if (orgChanged) {
        // A move: one row for each org, each with only that org's values.
        const { source, destination } = splitOrgMoveChanges(changes ?? {});
        await logAudit({
          organizationId: targetOrgId,
          userId: authUser.id,
          actionCode: "API_UPDATE",
          entityName: "api",
          entityId: apiId,
          metadata: { movedToOrganizationId: effectiveOrgId },
          changes: source,
          createdAtUtc: nowUtc()
        });
        await logAudit({
          organizationId: effectiveOrgId,
          userId: authUser.id,
          actionCode: "API_UPDATE",
          entityName: "api",
          entityId: apiId,
          metadata: { ...(body as Record<string, unknown>), movedFromOrganizationId: targetOrgId },
          changes: destination,
          createdAtUtc: nowUtc()
        });
      } else {
        await logAudit({
          organizationId: targetOrgId,
          userId: authUser.id,
          actionCode: "API_UPDATE",
          entityName: "api",
          entityId: apiId,
          metadata: body as Record<string, unknown>,
          changes,
          createdAtUtc: nowUtc()
        });
      }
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
    let changes: AuditChanges;
    try {
      changes = await withTransaction(async (q) => {
        const locked = assertUnchangedApi(await lockApiRow(q, apiId), targetOrgId);
        await q("UPDATE api_definitions SET is_enabled = 0, updated_UTC = ? WHERE id = ?", [now, apiId]);
        const before = apiSnapshot(locked);
        return auditChanges(before, { ...before, isEnabled: false });
      });
    } catch (error) {
      if (!(error instanceof TransactionRefused)) throw error;
      set.status = error.status;
      return buildError(error.code, error.message);
    }
    await logAudit({
      organizationId: targetOrgId,
      userId: authUser.id,
      actionCode: "API_ARCHIVE",
      entityName: "api",
      entityId: apiId,
      metadata: {},
      changes,
      createdAtUtc: now
    });
    return { ok: true };
  }, { response: { 200: OkResponse, 400: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse, ...authErrors } })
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
    let changes: AuditChanges;
    try {
      changes = await withTransaction(async (q) => {
        const locked = assertUnchangedApi(await lockApiRow(q, apiId), targetOrgId);
        await q("UPDATE api_definitions SET is_enabled = 1, updated_UTC = ? WHERE id = ?", [now, apiId]);
        const before = apiSnapshot(locked);
        return auditChanges(before, { ...before, isEnabled: true });
      });
    } catch (error) {
      if (!(error instanceof TransactionRefused)) throw error;
      set.status = error.status;
      return buildError(error.code, error.message);
    }
    await logAudit({
      organizationId: targetOrgId,
      userId: authUser.id,
      actionCode: "API_UNARCHIVE",
      entityName: "api",
      entityId: apiId,
      metadata: {},
      changes,
      createdAtUtc: now
    });
    return { ok: true };
  }, { response: { 200: OkResponse, 400: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse, ...authErrors } });
