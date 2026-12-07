// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
/** Pure helpers for the audit log page: change formatting and filter dates. */
import {
  addDays,
  comparePlainDates,
  localDayStartUtcIso,
  parsePlainDate,
} from "@/lib/datetime";

const EMPTY = "—";
const REDACTED = "[REDACTED]";
const MAX_VALUE_LENGTH = 80;

export type AuditChange = { before: unknown; after: unknown };
export type AuditChanges = Record<string, AuditChange>;

/** One changed field as text, e.g. "name: Acme → Acme Ltd". */
export type FormattedChange = { field: string; text: string; hidden: boolean };

/** A value as plain text: null as "—", objects and arrays as JSON. */
export function formatChangeValue(value: unknown): string {
  if (value === null || value === undefined) return EMPTY;
  let text: string;
  if (typeof value === "string") text = value === "" ? '""' : value;
  else if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") text = String(value);
  else {
    try {
      text = JSON.stringify(value) ?? EMPTY;
    } catch {
      text = EMPTY;
    }
  }
  return text.length > MAX_VALUE_LENGTH ? `${text.slice(0, MAX_VALUE_LENGTH - 1)}…` : text;
}

/** The list shown in the Changes column; empty when nothing changed. */
export function formatChanges(changes: AuditChanges | null | undefined): FormattedChange[] {
  if (!changes || typeof changes !== "object") return [];
  return Object.entries(changes).map(([field, change]) => {
    const before = change?.before;
    const after = change?.after;
    // A secret: both sides hidden (or one side empty). In a move between
    // organisations, one side is hidden: the other org's value.
    const beforeHidden = before === REDACTED;
    const afterHidden = after === REDACTED;
    if ((beforeHidden || before === null || before === undefined) && (afterHidden || after === null || after === undefined) && (beforeHidden || afterHidden)) {
      return { field, text: `${field}: changed (hidden)`, hidden: true };
    }
    const side = (value: unknown, hidden: boolean) => (hidden ? "(hidden)" : formatChangeValue(value));
    return {
      field,
      text: `${field}: ${side(before, beforeHidden)} → ${side(after, afterHidden)}`,
      hidden: beforeHidden || afterHidden,
    };
  });
}

/** "user #12", or just the entity when there is no target id. */
export function formatTarget(entity: string, targetId: number | null | undefined): string {
  return targetId === null || targetId === undefined ? entity : `${entity} #${targetId}`;
}

export type AuditDateRange = { from?: string; to?: string; error?: string };

/**
 * The From/To day fields (local "yyyy-MM-dd") as API instants: "from" is the
 * start of the local From day (inclusive), "to" the start of the day after the
 * local To day (exclusive), so the whole To day is included. A blank or not
 * yet complete field is not applied (the input shows its own validation).
 */
export function auditDateRange(from: string, to: string): AuditDateRange {
  const fromDay = parsePlainDate(from.trim());
  const toDay = parsePlainDate(to.trim());
  const range: AuditDateRange = {};
  if (fromDay && toDay && comparePlainDates(fromDay, toDay) > 0) {
    return { error: "From must be on or before To." };
  }
  if (fromDay) {
    const start = localDayStartUtcIso(from.trim());
    if (!start) return { error: `${from.trim()} does not exist in your time zone.` };
    range.from = start;
  }
  if (toDay) {
    const dayAfter = addDays(toDay, 1);
    const end = localDayStartUtcIso(
      `${String(dayAfter.year).padStart(4, "0")}-${String(dayAfter.month).padStart(2, "0")}-${String(dayAfter.day).padStart(2, "0")}`,
    );
    if (!end) return { error: `The day after ${to.trim()} does not start at midnight in your time zone; pick another To date.` };
    range.to = end;
  }
  return range;
}
