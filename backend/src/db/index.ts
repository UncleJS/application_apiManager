// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import type { RowDataPacket } from "mysql2/promise";
import { pool } from "./client";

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
 * Runs `fn` in one transaction on one pooled connection: commit when it
 * resolves, roll back (and rethrow) when it throws.
 */
export async function withTransaction<T>(fn: (q: Query) => Promise<T>): Promise<T> {
  const conn = await pool.getConnection();
  const q: Query = async <R = RowDataPacket[]>(sqlText: string, params: QueryValue[] = []) => {
    const [rows] = await conn.execute(sqlText, params);
    return rows as R;
  };
  try {
    await conn.beginTransaction();
    const result = await fn(q);
    await conn.commit();
    return result;
  } catch (error) {
    try {
      await conn.rollback();
    } catch {
      // The original error matters more than a failed rollback.
    }
    throw error;
  } finally {
    conn.release();
  }
}

export type LockedUserRow = { organization_id: number | string; status_id: number | string };

/**
 * Locks one users row (FOR UPDATE) inside a transaction. Only the users row:
 * joining a lookup table such as user_statuses would lock its shared row too
 * and serialise unrelated work. Returns undefined when the user is gone.
 */
export async function lockUserRow(q: Query, userId: number): Promise<LockedUserRow | undefined> {
  const rows = await q<LockedUserRow[]>("SELECT organization_id, status_id FROM users WHERE id = ? FOR UPDATE", [userId]);
  return rows[0];
}
