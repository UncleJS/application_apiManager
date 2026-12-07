// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
/**
 * The one place the UI formats and parses dates.
 *
 * - The API sends and receives UTC as ISO 8601 with "Z".
 * - The UI shows the viewer's local time as "yyyy-MM-dd HH:mm:ss" (24 h) and
 *   dates alone as "yyyy-MM-dd".
 * - Strings are built from explicit Date getters, never from the browser or
 *   OS locale (no toLocale*String, no Intl.DateTimeFormat).
 */

const EMPTY = "—";

const pad = (n: number, width = 2) => String(n).padStart(width, "0");

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const LOCAL_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/;
// UTC from the API: ISO with Z or an offset, or the backend's SQL form
// ("yyyy-MM-dd HH:mm:ss", which is UTC by convention).
const API_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;
const API_SQL = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

/** A calendar date with no time zone (month is 1-12). */
export type PlainDate = { year: number; month: number; day: number };

/** Parse a UTC timestamp from the API. Returns null for anything else. */
export function parseApiUtc(value: string | Date | null | undefined): Date | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const text = value.trim();
  let iso: string;
  if (API_ISO.test(text)) iso = text;
  else if (API_SQL.test(text)) iso = `${text.replace(" ", "T")}Z`;
  else return null;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** A calendar date as "yyyy-MM-dd". */
export function formatPlainDate(date: PlainDate): string {
  return `${pad(date.year, 4)}-${pad(date.month)}-${pad(date.day)}`;
}

/** The local calendar date of an instant. */
export function toLocalPlainDate(date: Date): PlainDate {
  return { year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate() };
}

/** UTC from the API shown in the viewer's local time: "yyyy-MM-dd HH:mm:ss". */
export function formatLocalDateTime(value: string | Date | null | undefined): string {
  const date = parseApiUtc(value);
  if (!date) return EMPTY;
  return (
    `${formatPlainDate(toLocalPlainDate(date))} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

/** UTC from the API shown as the viewer's local date: "yyyy-MM-dd". */
export function formatLocalDate(value: string | Date | null | undefined): string {
  const date = parseApiUtc(value);
  return date ? formatPlainDate(toLocalPlainDate(date)) : EMPTY;
}

/** The viewer's UTC offset at an instant, e.g. "UTC-05:00". */
export function formatUtcOffset(date: Date = new Date()): string {
  const minutes = -date.getTimezoneOffset();
  const sign = minutes < 0 ? "-" : "+";
  const abs = Math.abs(minutes);
  return `UTC${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function daysInMonth(year: number, month: number): number {
  // Day 0 of the next month is the last day of this one (no time zone involved).
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function validPlainDate(year: number, month: number, day: number): PlainDate | null {
  // Four-digit years only: 0001-0999 are typos here, and Date maps 0-99 to 19xx.
  if (year < 1000 || month < 1 || month > 12 || day < 1) return null;
  if (day > daysInMonth(year, month)) return null;
  return { year, month, day };
}

/** Strictly parse "yyyy-MM-dd" as a calendar date. Rejects 2026-02-30 etc. */
export function parsePlainDate(value: string): PlainDate | null {
  const m = DATE_ONLY.exec(value);
  if (!m) return null;
  return validPlainDate(Number(m[1]), Number(m[2]), Number(m[3]));
}

export function isValidDateOnly(value: string): boolean {
  return parsePlainDate(value) !== null;
}

/** Compare two calendar dates: negative, zero or positive. */
export function comparePlainDates(a: PlainDate, b: PlainDate): number {
  return a.year - b.year || a.month - b.month || a.day - b.day;
}

/** Add days to a calendar date (month and year roll over). */
export function addDays(date: PlainDate, days: number): PlainDate {
  const d = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

/** Add months, clamping the day to the target month (Jan 31 + 1 = Feb 28/29). */
export function addMonths(date: PlainDate, months: number): PlainDate {
  const index = date.year * 12 + (date.month - 1) + months;
  const year = Math.floor(index / 12);
  const month = (index % 12) + 1;
  return { year, month, day: Math.min(date.day, daysInMonth(year, month)) };
}

/** ISO weekday, 1 = Monday ... 7 = Sunday. */
export function isoWeekday(date: PlainDate): number {
  const d = new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
  return d === 0 ? 7 : d;
}

/** "yyyy-MM" heading for a month. */
export function formatYearMonth(year: number, month: number): string {
  return `${pad(year, 4)}-${pad(month)}`;
}

/**
 * The weeks (Monday first) shown for a month, each a list of 7 dates; days of
 * the neighbouring months fill the first and last week.
 */
export function monthGrid(year: number, month: number): PlainDate[][] {
  const first: PlainDate = { year, month, day: 1 };
  let cursor = addDays(first, 1 - isoWeekday(first));
  const weeks: PlainDate[][] = [];
  do {
    const week: PlainDate[] = [];
    for (let i = 0; i < 7; i++) {
      week.push(cursor);
      cursor = addDays(cursor, 1);
    }
    weeks.push(week);
  } while (cursor.month === month);
  return weeks;
}

/** The viewer's local "today". */
export function todayPlainDate(now: Date = new Date()): PlainDate {
  return toLocalPlainDate(now);
}

/** An instant as API UTC ISO 8601 with "Z", without milliseconds. */
export function toUtcIso(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function localInstant(
  date: PlainDate,
  hours: number,
  minutes: number,
  seconds: number,
): Date | null {
  // setFullYear, not the Date constructor, which maps years 0-99 to 1900-1999.
  const d = new Date(2000, 0, 1, 12, 0, 0, 0);
  d.setFullYear(date.year, date.month - 1, date.day);
  d.setHours(hours, minutes, seconds, 0);
  // A wall-clock time skipped by a DST change comes back shifted: reject it.
  if (
    d.getFullYear() !== date.year ||
    d.getMonth() !== date.month - 1 ||
    d.getDate() !== date.day ||
    d.getHours() !== hours ||
    d.getMinutes() !== minutes ||
    d.getSeconds() !== seconds
  ) {
    return null;
  }
  return d;
}

/** Local "yyyy-MM-dd HH:mm:ss" (24 h) typed by the user, as UTC ISO with "Z". */
export function localDateTimeToUtcIso(value: string): string | null {
  const m = LOCAL_DATE_TIME.exec(value.trim());
  if (!m) return null;
  const date = validPlainDate(Number(m[1]), Number(m[2]), Number(m[3]));
  const [h, mi, s] = [Number(m[4]), Number(m[5]), Number(m[6])];
  if (!date || h > 23 || mi > 59 || s > 59) return null;
  const instant = localInstant(date, h, mi, s);
  return instant ? toUtcIso(instant) : null;
}

/** The first instant of a local day, or null if the zone skipped that day. */
function localDayStart(date: PlainDate): Date | null {
  // Midnight can be skipped by DST in a few zones; the day then starts at 01:00.
  return localInstant(date, 0, 0, 0) ?? localInstant(date, 1, 0, 0);
}

/** Local "yyyy-MM-dd" as the UTC instant of the start of that local day. */
export function localDayStartUtcIso(value: string): string | null {
  const date = parsePlainDate(value);
  if (!date) return null;
  const instant = localDayStart(date);
  return instant ? toUtcIso(instant) : null;
}

/**
 * Local "yyyy-MM-dd" as the UTC instant of the last second of that local day:
 * the start of the next local day minus 1 s. Unlike 23:59:59 local, this stays
 * right when clocks fall back at midnight (23:00-24:00 then happens twice).
 */
export function localDayEndUtcIso(value: string): string | null {
  const date = parsePlainDate(value);
  if (!date) return null;
  if (!localDayStart(date)) return null;
  const next = localDayStart(addDays(date, 1));
  // The next local day can itself be skipped (Samoa, 2011-12-30).
  const instant = next ? new Date(next.getTime() - 1000) : localInstant(date, 23, 59, 59);
  return instant ? toUtcIso(instant) : null;
}

/**
 * The viewer's current local week (Monday to Sunday) or month, as
 * ["yyyy-MM-dd", "yyyy-MM-dd"] for localDateRangeToUtc.
 */
export function defaultReportDays(kind: "week" | "month", now: Date = new Date()): [string, string] {
  const today = todayPlainDate(now);
  if (kind === "week") {
    const monday = addDays(today, 1 - isoWeekday(today));
    return [formatPlainDate(monday), formatPlainDate(addDays(monday, 6))];
  }
  const first = { year: today.year, month: today.month, day: 1 };
  const last = { ...first, day: daysInMonth(today.year, today.month) };
  return [formatPlainDate(first), formatPlainDate(last)];
}

export type UtcRange = { from?: string; to?: string };

/**
 * A report range typed as local dates, as UTC instants for the API: "from" is
 * the start of the local day, "to" the end of it. With only "to", the range is
 * that one local day. Throws a user-facing message when invalid.
 */
export function localDateRangeToUtc(from: string, to: string): UtcRange | undefined {
  const fromText = from.trim();
  const toText = to.trim();
  if (!fromText && !toText) return undefined;
  if (fromText && !isValidDateOnly(fromText)) throw new Error("From must be a date as yyyy-MM-dd.");
  if (toText && !isValidDateOnly(toText)) throw new Error("To must be a date as yyyy-MM-dd.");
  if (fromText && toText && comparePlainDates(parsePlainDate(fromText)!, parsePlainDate(toText)!) > 0) {
    throw new Error("From must be on or before To.");
  }
  // A boundary is null only for a local day the time zone skipped entirely;
  // never drop it quietly (that would widen the range).
  const range: UtcRange = {};
  const startDay = fromText || toText;
  const start = localDayStartUtcIso(startDay);
  if (!start) throw new Error(`${startDay} does not exist in your time zone.`);
  range.from = start;
  if (toText) {
    const end = localDayEndUtcIso(toText);
    if (!end) throw new Error(`${toText} does not exist in your time zone.`);
    range.to = end;
  }
  return range;
}
