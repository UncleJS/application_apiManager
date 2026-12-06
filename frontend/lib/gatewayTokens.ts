// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { parseApiUtc, toUtcIso } from "@/lib/datetime";

/** Lifetimes offered when creating a token, in days. The server maximum is added. */
const STANDARD_TTL_DAYS = [7, 30, 60, 90, 180, 365];
const DAY_MS = 24 * 60 * 60 * 1000;

/** The "Expires in" choices for a server maximum of `maxDays`, ascending. */
export function tokenTtlOptions(maxDays: number): number[] {
  const max = Math.max(1, Math.floor(maxDays));
  const options = STANDARD_TTL_DAYS.filter((days) => days <= max);
  if (!options.includes(max)) options.push(max);
  return options;
}

/** The default choice: 30 days, or the maximum when that is shorter. */
export function defaultTokenTtl(maxDays: number): number {
  const options = tokenTtlOptions(maxDays);
  return options.includes(30) ? 30 : options[options.length - 1];
}

/** The expiry sent to the API: now + `days`, as UTC ISO 8601 with Z. */
export function tokenExpiresAt(days: number, now: Date = new Date()): string {
  return toUtcIso(new Date(now.getTime() + days * DAY_MS));
}

export function tokenTtlLabel(days: number): string {
  if (days === 365) return "1 year";
  return days === 1 ? "1 day" : `${days} days`;
}

export type TokenState = "active" | "expired" | "revoked";

/** State from the timestamps, for a row the server has not labelled. */
export function tokenStateOf(
  token: { revoked_at_utc: string | null; expires_at_utc: string; state?: TokenState },
  now: Date = new Date()
): TokenState {
  if (token.revoked_at_utc) return "revoked";
  const expires = parseApiUtc(token.expires_at_utc);
  if (!expires || expires <= now) return "expired";
  return token.state === "expired" ? "expired" : "active";
}
