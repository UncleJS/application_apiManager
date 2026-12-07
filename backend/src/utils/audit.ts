// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { toUtcIso } from "./datetime";

const REDACTED = "[REDACTED]";

/** A key whose value must never reach the audit log (metadata or changes). */
export function isSecretAuditKey(key: string): boolean {
  const lower = key.toLowerCase();
  // "token" itself would be a gateway token secret; tokenId/tokenPrefix are fine.
  return lower.includes("password") || lower.includes("secret") || lower === "token" || lower.includes("hash");
}

export function sanitizeAuditMetadata(metadata?: Record<string, unknown>): Record<string, unknown> {
  if (!metadata) {
    return {};
  }

  const sanitized = { ...metadata };
  for (const key of Object.keys(sanitized)) {
    if (isSecretAuditKey(key)) {
      sanitized[key] = REDACTED;
    }
  }

  return sanitized;
}

/** One changed field: its value before and after the action. */
export type AuditChange = { before: AuditValue; after: AuditValue };
/** Changed fields by name (API field names, e.g. `name`, `status`, `organizationId`). */
export type AuditChanges = Record<string, AuditChange>;
export type AuditValue = string | number | boolean | null | AuditValue[];

/** Longest string kept for one value; longer ones are cut and marked. */
export const AUDIT_VALUE_MAX_CHARS = 500;

/**
 * Normalises one value for the audit log, so equal values compare equal and
 * the JSON is stable: Date to ISO 8601 with Z, bigint and numeric strings of
 * id-like columns stay as given (callers pass numbers), undefined to null,
 * long strings cut to AUDIT_VALUE_MAX_CHARS with a trailing "…".
 */
export function auditValue(value: unknown): AuditValue {
  if (value === undefined || value === null) return null;
  if (value instanceof Date) return toUtcIso(value);
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.map(auditValue);
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > AUDIT_VALUE_MAX_CHARS ? `${text.slice(0, AUDIT_VALUE_MAX_CHARS)}…` : text;
}

function sameValue(a: AuditValue, b: AuditValue): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Before/after values of the fields an action changed. `before` is null for a
 * create, `after` null for a delete. Only fields whose value differs are kept;
 * an empty result means nothing changed. Secret fields (password, hash,
 * secret, token) are recorded as changed with both values "[REDACTED]", never
 * with their values.
 *
 * Callers pass plain objects keyed by API field name, with lookups already
 * resolved to their names (status "active", role "org_admin") and times as
 * Date or ISO 8601 UTC strings.
 */
export function auditChanges(
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null
): AuditChanges {
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
  const changes: AuditChanges = {};
  for (const key of keys) {
    const was = auditValue(before?.[key]);
    const now = auditValue(after?.[key]);
    if (sameValue(was, now)) continue;
    changes[key] = isSecretAuditKey(key)
      ? { before: was === null ? null : REDACTED, after: now === null ? null : REDACTED }
      : { before: was, after: now };
  }
  return changes;
}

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

/**
 * The two audit rows of a move between organisations (a user or an API whose
 * organizationId changed). Org admins read only their own org's rows, so each
 * row shows only that org's side: the source row keeps the before values and
 * hides the after values of the other fields, the destination row the
 * reverse. organizationId itself is shown in full in both. A global admin
 * reads both rows, so nothing is lost.
 */
export function splitOrgMoveChanges(
  changes: AuditChanges,
  key = "organizationId"
): { source: AuditChanges; destination: AuditChanges } {
  const source: AuditChanges = {};
  const destination: AuditChanges = {};
  for (const [field, change] of Object.entries(changes)) {
    if (field === key) {
      source[field] = change;
      destination[field] = change;
      continue;
    }
    source[field] = { before: change.before, after: change.after === null ? null : REDACTED };
    destination[field] = { before: change.before === null ? null : REDACTED, after: change.after };
  }
  return { source, destination };
}
