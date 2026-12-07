// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { DrizzleQueryError } from "drizzle-orm";

/**
 * drizzle-orm 0.44+ wraps every driver error from `db.execute()` in a
 * DrizzleQueryError; the mysql2 error (with `code`) is its `cause`. Its own
 * message is "Failed query: <sql>\nparams: <params>", which carries password
 * hashes and client IPs, so it must never be logged.
 */
export function unwrapDbError(error: unknown): unknown {
  return error instanceof DrizzleQueryError ? error.cause : error;
}

function errorCode(error: unknown): string {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : "";
}

/** True for a MySQL/MariaDB duplicate-key error, wrapped or not. */
export function isDuplicateEntryError(error: unknown): boolean {
  return errorCode(unwrapDbError(error)) === "ER_DUP_ENTRY";
}

/** True for an InnoDB deadlock (ER_LOCK_DEADLOCK, 1213), wrapped or not. */
export function isDeadlockError(error: unknown): boolean {
  const inner = unwrapDbError(error);
  if (errorCode(inner) === "ER_LOCK_DEADLOCK") return true;
  return typeof inner === "object" && inner !== null && "errno" in inner && inner.errno === 1213;
}

/**
 * Log-safe text for an error: for a database error the driver's message and
 * code, never the SQL parameters; other errors keep their message.
 */
export function dbErrorMessage(error: unknown): string {
  const inner = unwrapDbError(error);
  const code = errorCode(inner) ? ` [${errorCode(inner)}]` : "";
  if (inner instanceof Error) return `${inner.message}${code}`;
  if (error instanceof DrizzleQueryError) return `database query failed${code}`;
  return String(inner);
}

/**
 * What to hand to console.error: a database error as redacted text, anything
 * else unchanged (keeps its stack).
 */
export function loggableError(error: unknown): unknown {
  return error instanceof DrizzleQueryError ? dbErrorMessage(error) : error;
}
