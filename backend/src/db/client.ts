// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";
import * as schema from "./schema";
import { config } from "../config";
import { applySessionTimeZone, type RawConnection } from "./timezone";

const pool = mysql.createPool({
  host: config.db.host,
  port: config.db.port,
  user: config.db.user,
  password: config.db.password,
  database: config.db.database,
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  timezone: "Z",
  dateStrings: true
});

// The "connection" event hands over the callback-style connection; a query
// queued here runs before any query the pool later sends on it.
pool.on("connection", (connection) => applySessionTimeZone(connection as unknown as RawConnection));

export const db = drizzle(pool, { schema, mode: "default" });
export { pool };
