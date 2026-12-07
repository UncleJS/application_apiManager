// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { db } from "./db/client";
import { dbErrorMessage } from "./db/errors";
import { sql } from "drizzle-orm";
import { sanitizeAuditMetadata, type AuditChanges } from "./utils/audit";
import { nowUtc } from "./utils/datetime";
import { truncateChars } from "./utils/text";

// Column sizes from the schema (0000_initial_schema.sql). Values are cut to fit
// before insert, so a long path or header never turns a log write into an error.
export const ACCESS_LOG_PATH_MAX = 500;
const ACCESS_LOG_METHOD_MAX = 10;
const CLIENT_IP_MAX = 64;

export { truncateChars };

export type AccessLogEntry = {
  organizationId: number;
  userId: number | null;
  apiId: number;
  method: string;
  path: string;
  status: number;
  requestBytes: number;
  responseBytes: number;
  responseHeaderBytes: number;
  durationMs: number;
  clientIp: string;
  denyReasonCode?: string | null;
  createdAtUtc: string;
  /** The gateway API token the request carried (its id, never the secret). */
  gatewayTokenId?: number | null;
};

/** The free-text access-log columns, cut to their column sizes. */
export function fitAccessLogText(params: Pick<AccessLogEntry, "method" | "path" | "clientIp">) {
  return {
    method: truncateChars(params.method, ACCESS_LOG_METHOD_MAX),
    path: truncateChars(params.path, ACCESS_LOG_PATH_MAX),
    clientIp: truncateChars(params.clientIp, CLIENT_IP_MAX)
  };
}

export async function logAccess(params: AccessLogEntry): Promise<void> {
  const reasonId = params.denyReasonCode ? await getDenyReasonId(params.denyReasonCode) : null;
  const { method, path, clientIp } = fitAccessLogText(params);

  await db.execute(
    sql`INSERT INTO access_logs (organization_id, user_id, api_id, method, path, status, request_bytes, response_bytes, response_header_bytes, duration_ms, client_ip, deny_reason_id, created_UTC, gateway_token_id) VALUES (${params.organizationId}, ${params.userId}, ${params.apiId}, ${method}, ${path}, ${params.status}, ${params.requestBytes}, ${params.responseBytes}, ${params.responseHeaderBytes}, ${params.durationMs}, ${clientIp}, ${reasonId}, ${params.createdAtUtc}, ${params.gatewayTokenId ?? null})`
  );
}

export type AuditEntry = {
  organizationId: number | null;
  userId: number | null;
  actionCode: string;
  /** The kind of the changed row (audit_entities.name: "user", "org", ...). */
  entityName: string;
  /** The id of the changed row, stored as audit_logs.target_id. */
  entityId: number | null;
  metadata?: Record<string, unknown>;
  /**
   * Before/after values of the fields this action changed, from
   * auditChanges(). Omit (null) for events that change no data (login,
   * logout); an action that changes data always passes it.
   */
  changes?: AuditChanges | null;
  createdAtUtc: string;
};

/** Longest changes_json kept (TEXT holds 65,535 bytes; values are cut first). */
const AUDIT_CHANGES_MAX_CHARS = 16_000;

export function auditChangesJson(changes: AuditChanges | null | undefined): string | null {
  if (!changes) return null;
  const json = JSON.stringify(changes);
  // Very wide changes (many long values): keep the field names, drop values.
  if (json.length <= AUDIT_CHANGES_MAX_CHARS) return json;
  const names: AuditChanges = {};
  for (const key of Object.keys(changes)) names[key] = { before: "[TRUNCATED]", after: "[TRUNCATED]" };
  return JSON.stringify(names);
}

export async function logAudit(params: AuditEntry): Promise<void> {
  const actionId = await getAuditActionId(params.actionCode);
  const entityId = await getAuditEntityId(params.entityName);

  await db.execute(
    sql`INSERT INTO audit_logs (organization_id, user_id, action_id, entity_id, target_id, metadata_json, changes_json, created_UTC) VALUES (${params.organizationId}, ${params.userId}, ${actionId}, ${entityId}, ${params.entityId}, ${JSON.stringify(sanitizeAuditMetadata(params.metadata))}, ${auditChangesJson(params.changes)}, ${params.createdAtUtc})`
  );
}

/**
 * Audit write for security events on request paths (login, logout, revoke): a
 * failure is logged server-side and never changes the response.
 */
export async function logSecurityEvent(params: Omit<AuditEntry, "createdAtUtc"> & { createdAtUtc?: string }): Promise<void> {
  try {
    await logAudit({ ...params, createdAtUtc: params.createdAtUtc ?? nowUtc() });
  } catch (error) {
    console.error("audit log write failed", params.actionCode, dbErrorMessage(error));
  }
}

/** Raised when a deny reason code is not seeded in `deny_reasons`. */
export class UnknownDenyReasonError extends Error {
  constructor(code: string) {
    super(`Unknown deny reason code: ${code}. Add it to deny_reasons in a migration.`);
    this.name = "UnknownDenyReasonError";
  }
}

async function getDenyReasonId(code: string): Promise<number> {
  const rows = await db.execute(sql`SELECT id FROM deny_reasons WHERE code = ${code}`);
  const data = rows[0] as unknown as { id: number }[];
  if (!data || data.length === 0) {
    // Storing NULL would make a denial count as "allowed" in reports.
    throw new UnknownDenyReasonError(code);
  }
  return data[0].id;
}

async function getAuditActionId(code: string): Promise<number> {
  const rows = await db.execute(sql`SELECT id FROM audit_actions WHERE code = ${code}`);
  const data = rows[0] as unknown as { id: number }[];
  if (data && data.length > 0) {
    return data[0].id;
  }
  await db.execute(sql`INSERT IGNORE INTO audit_actions (code) VALUES (${code})`);
  const created = await db.execute(sql`SELECT id FROM audit_actions WHERE code = ${code}`);
  const createdRows = created[0] as unknown as { id: number }[];
  if (!createdRows || createdRows.length === 0) {
    throw new Error(`Unknown audit action: ${code}`);
  }
  return createdRows[0].id;
}

async function getAuditEntityId(name: string): Promise<number> {
  const rows = await db.execute(sql`SELECT id FROM audit_entities WHERE name = ${name}`);
  const data = rows[0] as unknown as { id: number }[];
  if (!data || data.length === 0) {
    throw new Error(`Unknown audit entity: ${name}`);
  }
  return data[0].id;
}
