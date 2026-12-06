// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
/**
 * Base-path ownership and matching rules.
 *
 * A base path belongs to exactly one organization. These pure helpers hold the
 * rules so the proxy matcher and the API create/update routes agree, and so the
 * rules are unit-testable without a database.
 *
 * - Matching is exact and case-sensitive: a request path `p` matches a base path
 *   `bp` only when `p === bp` or `p` starts with `bp + "/"`. No SQL LIKE, so `_`
 *   and `%` are plain characters. The longest matching base path wins.
 * - Ownership: a base path may not equal, contain, or sit inside a base path
 *   owned by a DIFFERENT organization. That comparison ignores case, so another
 *   org can't register a look-alike such as `/ACME/orders` next to `/acme/orders`.
 * - Nesting inside the SAME organization is allowed (e.g. `/acme/orders` and
 *   `/acme/orders/v2`); the longest match routes the request.
 * - Archived (disabled) APIs keep their ownership: unarchiving must not create an
 *   overlap, and an org keeps its namespace while an API is temporarily off.
 * - Overlaps that predate these checks (or were written straight to the DB) are
 *   reported at startup (findCrossOrgOverlaps), and the gateway refuses a request
 *   whose longest match belongs to a different org than a shorter matching
 *   ancestor instead of routing it to the nested foreign API (selectGatewayMatch).
 */

/** Matches the `base_path VARCHAR(200)` column. Longer prefixes can't be stored. */
export const MAX_BASE_PATH_LENGTH = 200;

/** True when `pathname` is served by `basePath` (exact, case-sensitive). */
export function pathMatchesBasePath(pathname: string, basePath: string): boolean {
  return pathname === basePath || pathname.startsWith(`${basePath}/`);
}

/**
 * Every prefix of `pathname` that could be a stored base path: the path itself
 * and each slash-delimited parent, longest first, skipping anything longer than
 * the column allows. `/a/b/c` gives `["/a/b/c", "/a/b", "/a"]`.
 */
export function basePathCandidates(pathname: string): string[] {
  const candidates: string[] = [];
  if (pathname.length > 1 && pathname.length <= MAX_BASE_PATH_LENGTH) {
    candidates.push(pathname);
  }
  for (let i = Math.min(pathname.length, MAX_BASE_PATH_LENGTH + 1) - 1; i > 0; i -= 1) {
    if (pathname[i] === "/") {
      const prefix = pathname.slice(0, i);
      if (prefix.length > 1 && !candidates.includes(prefix)) {
        candidates.push(prefix);
      }
    }
  }
  return candidates;
}

/** The row whose base path is the longest exact match for `pathname`, or null. */
export function pickLongestMatch<T extends { base_path: string }>(pathname: string, rows: T[]): T | null {
  let best: T | null = null;
  for (const row of rows) {
    if (!pathMatchesBasePath(pathname, row.base_path)) {
      continue;
    }
    if (!best || row.base_path.length > best.base_path.length) {
      best = row;
    }
  }
  return best;
}

/** True when the two base paths are equal or one sits inside the other, ignoring case. */
export function basePathsOverlap(a: string, b: string): boolean {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}

export type BasePathOwner = { id: number; organization_id: number; base_path: string };

/**
 * True when `basePath`, owned by `organizationId`, would overlap a base path
 * owned by another organization. `excludeApiId` skips the API being updated.
 */
export function hasCrossOrgConflict(
  basePath: string,
  organizationId: number,
  existing: BasePathOwner[],
  excludeApiId?: number
): boolean {
  return existing.some(
    (row) =>
      Number(row.id) !== excludeApiId &&
      Number(row.organization_id) !== Number(organizationId) &&
      basePathsOverlap(basePath, row.base_path)
  );
}

/** One cross-org overlapping pair, `outer` being the shorter (or equal) path. */
export type BasePathOverlap<T extends BasePathOwner = BasePathOwner> = { outer: T; inner: T };

/**
 * Every pair of base paths owned by different organizations that overlap
 * (equal or nested, ignoring case). Used to report overlaps that already exist.
 */
export function findCrossOrgOverlaps<T extends BasePathOwner>(rows: T[]): BasePathOverlap<T>[] {
  const pairs: BasePathOverlap<T>[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    for (let j = i + 1; j < rows.length; j += 1) {
      const a = rows[i];
      const b = rows[j];
      if (Number(a.organization_id) === Number(b.organization_id) || !basePathsOverlap(a.base_path, b.base_path)) {
        continue;
      }
      pairs.push(a.base_path.length <= b.base_path.length ? { outer: a, inner: b } : { outer: b, inner: a });
    }
  }
  return pairs;
}

/**
 * Gateway routing decision for `pathname`.
 * - `match`: the longest exact match, or null.
 * - `conflict`: set when a shorter matching ancestor belongs to a different org
 *   than `match`; it is the outermost such ancestor (the namespace owner). The
 *   request must then be refused rather than routed to `match`.
 */
export function selectGatewayMatch<T extends { organization_id: number; base_path: string }>(
  pathname: string,
  rows: T[]
): { match: T | null; conflict: T | null } {
  const matches = rows
    .filter((row) => pathMatchesBasePath(pathname, row.base_path))
    .sort((a, b) => a.base_path.length - b.base_path.length);
  if (matches.length === 0) {
    return { match: null, conflict: null };
  }
  const match = matches[matches.length - 1];
  const conflict = matches.find((row) => Number(row.organization_id) !== Number(match.organization_id)) ?? null;
  return { match, conflict };
}
