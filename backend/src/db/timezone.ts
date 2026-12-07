// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
export const SESSION_TIME_ZONE_SQL = "SET time_zone = '+00:00'";

export type RawConnection = { query: (sqlText: string, callback?: (error: Error | null) => void) => unknown };

/**
 * Pins a new pooled connection to UTC, so NOW(), CURRENT_TIMESTAMP and
 * TIMESTAMP columns never follow the server's or container's local zone.
 * (mysql2's `timezone: "Z"` only affects how JS Dates are converted.)
 */
export function applySessionTimeZone(connection: RawConnection): void {
  connection.query(SESSION_TIME_ZONE_SQL, (error) => {
    if (error) {
      console.error("could not set session time_zone to UTC:", error.message);
    }
  });
}
