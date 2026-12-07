// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import type { RowDataPacket } from "mysql2/promise";
import { pool } from "./client";
import { isDeadlockError } from "./errors";

export type QueryValue =
  | string
  | number
  | bigint
  | boolean
  | Date
  | null
  | Buffer
  | Uint8Array
  | QueryValue[]
  | { [key: string]: QueryValue };

export async function query<T = RowDataPacket[]>(sqlText: string, params: QueryValue[] = []): Promise<T> {
  const [rows] = await pool.execute(sqlText, params);
  return rows as T;
}

/** Runs one statement: `query` itself, or the bound query of a transaction. */
export type Query = <T = RowDataPacket[]>(sqlText: string, params?: QueryValue[]) => Promise<T>;

/**
 * A request refused inside a transaction (after a re-check under a lock):
 * thrown to roll back, then answered with `status` and `code`.
 */
export class TransactionRefused extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

async function runTransaction<T>(fn: (q: Query) => Promise<T>): Promise<T> {
  const conn = await pool.getConnection();
  let reusable = true;
  const q: Query = async <R = RowDataPacket[]>(sqlText: string, params: QueryValue[] = []) => {
    const [rows] = await conn.execute(sqlText, params);
    return rows as R;
  };
  try {
    await conn.beginTransaction();
    const result = await fn(q);
    // A commit() error does not prove nothing was committed: the COMMIT may
    // have reached the server before the connection failed.
    await conn.commit();
    return result;
  } catch (error) {
    try {
      await conn.rollback();
    } catch {
      // The connection's state is unknown (a transaction may still be open):
      // never hand it back to the pool. The original error matters more.
      reusable = false;
    }
    throw error;
  } finally {
    if (reusable) conn.release();
    else conn.destroy();
  }
}

/**
 * Runs `fn` in one transaction on one pooled connection: commit when it
 * resolves, roll back (and rethrow) when it throws. A deadlock (InnoDB has
 * already rolled back) is logged and re-runs the whole of `fn` once, so `fn` must have no
 * side effects outside the transaction: audits and other writes that must
 * not repeat go after this returns.
 */
export async function withTransaction<T>(fn: (q: Query) => Promise<T>): Promise<T> {
  try {
    return await runTransaction(fn);
  } catch (error) {
    if (!isDeadlockError(error)) throw error;
    // Logged so deadlocks are visible; the statement and its values are not.
    console.warn("transaction deadlock (1213), InnoDB rolled back; retrying once");
    return runTransaction(fn);
  }
}

export type LockedUserRow = { organization_id: number | string; status_id: number | string; password_hash: string };

/**
 * Locks one users row (FOR UPDATE) inside a transaction. Only the users row:
 * joining a lookup table such as user_statuses would lock its shared row too
 * and serialise unrelated work. Returns undefined when the user is gone.
 *
 * Call it first in the transaction, before any plain (non-locking) read: the
 * first plain read fixes the REPEATABLE READ snapshot, and with
 * innodb_snapshot_isolation=ON a later locking read of a row changed since
 * that snapshot fails with ER_CHECKREAD.
 */
export async function lockUserRow(q: Query, userId: number): Promise<LockedUserRow | undefined> {
  const rows = await q<LockedUserRow[]>(
    "SELECT organization_id, status_id, password_hash FROM users WHERE id = ? FOR UPDATE",
    [userId]
  );
  return rows[0];
}
