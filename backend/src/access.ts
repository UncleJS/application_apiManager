// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { DateTime } from "luxon";
import { config } from "./config";
import { query } from "./db/index";
import {
  basePathCandidates,
  findCrossOrgOverlaps,
  selectGatewayMatch,
  type BasePathOverlap,
  type BasePathOwner
} from "./basePath";

export type ApiDefinition = {
  id: number;
  organization_id: number;
  name: string;
  base_path: string;
  target_url: string;
  is_public: number;
  is_enabled: number;
  always_on: number;
  /** Set by getMatchingApi when the path crosses a cross-org overlap; the request must be refused. */
  ownership_conflict?: boolean;
};

export type UserRecord = {
  id: number;
  organization_id: number;
  role: string;
  status: string;
};

export type AccessDecision = {
  allowed: boolean;
  reasonCode?: string;
  httpStatus?: number;
  user?: UserRecord | null;
  api?: ApiDefinition | null;
};

/**
 * Wall-clock time in the access-window zone (ACCESS_WINDOW_TZ, default
 * Africa/Johannesburg). Windows store a day of week and HH:mm without a zone,
 * so they are always compared with this zone's local time, never the
 * process's or the server's zone. Luxon resolves the offset per instant from
 * the IANA rules, so DST changes are followed.
 */
export function windowClock(instant: DateTime = DateTime.utc(), timeZone: string = config.accessWindowTimeZone): DateTime {
  const local = instant.setZone(timeZone);
  if (!local.isValid) {
    throw new Error(`invalid access window time zone: ${timeZone}`);
  }
  return local;
}

export type AccessWindowRow = {
  day_of_week: number;
  start_time: string;
  end_time: string;
  is_active: number;
};

function parseTimeToMinutes(time: string): number {
  const [hour, minute] = time.split(":").map((value) => Number.parseInt(value, 10));
  return hour * 60 + minute;
}

async function fetchWindows(subjectType: "user" | "api", subjectId: number) {
  return query<AccessWindowRow[]>(
    "SELECT day_of_week, start_time, end_time, is_active FROM access_windows WHERE subject_type = ? AND subject_id = ?",
    [subjectType, subjectId]
  );
}

/**
 * Pure window evaluation: is `now` inside any active window in `rows`?
 * Handles midnight-spanning windows (start_time > end_time), where the active
 * range rolls over into the next calendar day, so the matching day for the tail
 * end is the PREVIOUS day-of-week. Extracted from the DB fetch so the tricky
 * rollover logic is unit-testable without a database.
 */
export function evaluateWindows(rows: AccessWindowRow[], now: DateTime): boolean {
  if (!rows || rows.length === 0) {
    return false;
  }

  const currentDay = now.weekday;
  const previousDay = currentDay === 1 ? 7 : currentDay - 1;
  const currentMinutes = now.hour * 60 + now.minute;

  for (const row of rows) {
    if (row.is_active === 0) {
      continue;
    }
    const startMinutes = parseTimeToMinutes(row.start_time);
    const endMinutes = parseTimeToMinutes(row.end_time);

    if (startMinutes <= endMinutes) {
      if (row.day_of_week === currentDay && currentMinutes >= startMinutes && currentMinutes <= endMinutes) {
        return true;
      }
      continue;
    }

    if (row.day_of_week === currentDay && currentMinutes >= startMinutes) {
      return true;
    }
    if (row.day_of_week === previousDay && currentMinutes <= endMinutes) {
      return true;
    }
  }

  return false;
}

export async function isWithinWindows(subjectType: "user" | "api", subjectId: number, now: DateTime) {
  const rows = await fetchWindows(subjectType, subjectId);
  return evaluateWindows(rows ?? [], now);
}

export async function getMatchingApi(pathname: string): Promise<ApiDefinition | null> {
  // Load only rows whose base_path is one of the path's prefixes (parameterised
  // IN list, no LIKE wildcards), then pick the longest exact, case-sensitive
  // match in code, so neither `_`/`%` nor the column collation can widen a match.
  const candidates = basePathCandidates(pathname);
  if (candidates.length === 0) {
    return null;
  }
  const placeholders = candidates.map(() => "?").join(", ");
  const rows = await query<ApiDefinition[]>(
    `SELECT id, organization_id, name, base_path, target_url, is_public, is_enabled, always_on
     FROM api_definitions
     WHERE base_path IN (${placeholders})`,
    candidates
  );
  const { match, conflict } = selectGatewayMatch(pathname, rows ?? []);
  if (match && conflict) {
    // A pre-existing cross-org overlap: never route the outer org's traffic to a
    // nested API of another org. Return the namespace owner flagged so the proxy
    // denies with BASE_PATH_OWNERSHIP_CONFLICT (logged against the owner).
    console.warn(
      `WARN base-path ownership conflict: request ${JSON.stringify(pathname)} matched api ${match.id} (org ${match.organization_id}) ` +
        `inside api ${conflict.id} (org ${conflict.organization_id}); request refused`
    );
    return { ...conflict, ownership_conflict: true };
  }
  return match;
}

/**
 * Cross-org base-path overlaps already in the database (equal or nested,
 * ignoring case; archived APIs included). Create/update refuse new ones, but
 * rows from before that check, or written straight to the DB, can remain.
 * Each pair is logged as a WARN. Same query as in docs/operations.md.
 */
export async function reportBasePathOverlaps(): Promise<BasePathOverlap[]> {
  const rows = await query<BasePathOwner[]>("SELECT id, organization_id, base_path FROM api_definitions ORDER BY id");
  const overlaps = findCrossOrgOverlaps(rows ?? []);
  for (const { outer, inner } of overlaps) {
    console.warn(
      `WARN base-path overlap across orgs: api ${outer.id} (org ${outer.organization_id}, ${JSON.stringify(outer.base_path)}) ` +
        `and api ${inner.id} (org ${inner.organization_id}, ${JSON.stringify(inner.base_path)})`
    );
  }
  return overlaps;
}
