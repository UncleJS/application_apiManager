import { describe, expect, test } from "bun:test";
import {
  addMonths,
  defaultReportDays,
  formatLocalDate,
  formatLocalDateTime,
  formatUtcOffset,
  formatYearMonth,
  isValidDateOnly,
  localDateRangeToUtc,
  localDateTimeToUtcIso,
  localDayEndUtcIso,
  localDayStartUtcIso,
  monthGrid,
  parseApiUtc,
  parsePlainDate,
} from "./datetime";

// test-setup.ts (bunfig.toml preload) pins TZ=America/New_York and LANG=en_US,
// so local/UTC conversion and DST are really exercised, and a locale-based
// format would show up as M/d/yyyy or AM/PM.
describe("environment", () => {
  test("runs as a viewer in America/New_York with the en-US locale", () => {
    expect(process.env.TZ).toBe("America/New_York");
    expect(new Date("2026-01-15T12:00:00Z").getTimezoneOffset()).toBe(300);
    expect(process.env.LANG).toBe("en_US.UTF-8");
  });
});

describe("parseApiUtc", () => {
  test("accepts ISO with Z or an offset, and SQL UTC", () => {
    expect(parseApiUtc("2026-11-08T14:05:09Z")?.toISOString()).toBe("2026-11-08T14:05:09.000Z");
    expect(parseApiUtc("2026-11-08T14:05:09.123Z")?.toISOString()).toBe("2026-11-08T14:05:09.123Z");
    expect(parseApiUtc("2026-11-08T16:05:09+02:00")?.toISOString()).toBe("2026-11-08T14:05:09.000Z");
    expect(parseApiUtc("2026-11-08 14:05:09")?.toISOString()).toBe("2026-11-08T14:05:09.000Z");
  });

  test("rejects local or ambiguous strings", () => {
    expect(parseApiUtc("2026-11-08T14:05:09")).toBeNull();
    expect(parseApiUtc("11/08/2026")).toBeNull();
    expect(parseApiUtc("garbage")).toBeNull();
    expect(parseApiUtc("")).toBeNull();
    expect(parseApiUtc(null)).toBeNull();
  });
});

describe("display in local time", () => {
  test("formats as yyyy-MM-dd HH:mm:ss, 24 h", () => {
    // EST (UTC-5)
    expect(formatLocalDateTime("2026-11-08T14:05:09Z")).toBe("2026-11-08 09:05:09");
    expect(formatLocalDateTime("2026-01-15T23:30:00Z")).toBe("2026-01-15 18:30:00");
    // EDT (UTC-4), afternoon: no AM/PM
    expect(formatLocalDateTime("2026-07-01T20:00:01Z")).toBe("2026-07-01 16:00:01");
    // crosses the date line backwards
    expect(formatLocalDateTime("2026-03-01T02:00:00Z")).toBe("2026-02-28 21:00:00");
    expect(formatLocalDate("2026-03-01T02:00:00Z")).toBe("2026-02-28");
  });

  test("never shows locale formats", () => {
    const out = formatLocalDateTime("2026-07-01T20:00:01Z");
    expect(out).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    expect(out).not.toMatch(/AM|PM|\//);
  });

  test("shows a dash for missing values", () => {
    expect(formatLocalDateTime(null)).toBe("—");
    expect(formatLocalDate("nope")).toBe("—");
  });

  test("formats the UTC offset", () => {
    expect(formatUtcOffset(new Date("2026-01-15T12:00:00Z"))).toBe("UTC-05:00");
    expect(formatUtcOffset(new Date("2026-07-15T12:00:00Z"))).toBe("UTC-04:00");
  });
});

describe("parse user input", () => {
  test("validates yyyy-MM-dd strictly", () => {
    expect(isValidDateOnly("2026-02-28")).toBe(true);
    expect(isValidDateOnly("2028-02-29")).toBe(true);
    expect(isValidDateOnly("2026-02-29")).toBe(false);
    expect(isValidDateOnly("2026-13-01")).toBe(false);
    expect(isValidDateOnly("2026-04-31")).toBe(false);
    expect(isValidDateOnly("2026-4-1")).toBe(false);
    expect(isValidDateOnly("04/01/2026")).toBe(false);
    expect(isValidDateOnly("")).toBe(false);
    expect(parsePlainDate("2026-12-06")).toEqual({ year: 2026, month: 12, day: 6 });
  });

  test("converts local date-times to UTC ISO with Z", () => {
    expect(localDateTimeToUtcIso("2026-11-08 09:05:09")).toBe("2026-11-08T14:05:09Z");
    expect(localDateTimeToUtcIso("2026-07-01 16:00:01")).toBe("2026-07-01T20:00:01Z");
    expect(localDateTimeToUtcIso("2026-07-01 4:00:01")).toBeNull();
    expect(localDateTimeToUtcIso("2026-07-01 24:00:00")).toBeNull();
    expect(localDateTimeToUtcIso("2026-07-01T16:00:01")).toBeNull();
    // 2026-03-08 02:30 does not exist in New York (spring forward)
    expect(localDateTimeToUtcIso("2026-03-08 02:30:00")).toBeNull();
  });

  test("converts local day boundaries to UTC", () => {
    expect(localDayStartUtcIso("2026-12-06")).toBe("2026-12-06T05:00:00Z");
    expect(localDayEndUtcIso("2026-12-06")).toBe("2026-12-07T04:59:59Z");
    expect(localDayStartUtcIso("2026-07-04")).toBe("2026-07-04T04:00:00Z");
    expect(localDayStartUtcIso("2026-02-30")).toBeNull();
  });

  test("builds report ranges from local days", () => {
    expect(localDateRangeToUtc("", "")).toBeUndefined();
    expect(localDateRangeToUtc("2026-12-01", "2026-12-06")).toEqual({
      from: "2026-12-01T05:00:00Z",
      to: "2026-12-07T04:59:59Z",
    });
    // Only "to": that one local day.
    expect(localDateRangeToUtc("", "2026-12-06")).toEqual({
      from: "2026-12-06T05:00:00Z",
      to: "2026-12-07T04:59:59Z",
    });
    // Only "from": up to now (the backend's default end).
    expect(localDateRangeToUtc("2026-12-01", "")).toEqual({ from: "2026-12-01T05:00:00Z" });
    expect(() => localDateRangeToUtc("2026-12-07", "2026-12-06")).toThrow("on or before");
    expect(() => localDateRangeToUtc("2026-12-32", "")).toThrow("yyyy-MM-dd");
  });
});

describe("default report ranges", () => {
  test("use the local week and month", () => {
    // 2026-12-07 03:00Z is still Sunday 2026-12-06 22:00 in New York.
    const now = new Date("2026-12-07T03:00:00Z");
    expect(defaultReportDays("week", now)).toEqual(["2026-11-30", "2026-12-06"]);
    expect(defaultReportDays("month", now)).toEqual(["2026-12-01", "2026-12-31"]);
    expect(defaultReportDays("month", new Date("2028-02-10T12:00:00Z"))).toEqual(["2028-02-01", "2028-02-29"]);
  });
});

describe("calendar helpers", () => {
  test("month grid starts on Monday and covers the month", () => {
    const weeks = monthGrid(2026, 12);
    expect(weeks[0][0]).toEqual({ year: 2026, month: 11, day: 30 });
    expect(weeks.every((w) => w.length === 7)).toBe(true);
    const days = weeks.flat().filter((d) => d.month === 12);
    expect(days.length).toBe(31);
    expect(formatYearMonth(2026, 2)).toBe("2026-02");
  });

  test("adds months with clamping", () => {
    expect(addMonths({ year: 2026, month: 1, day: 31 }, 1)).toEqual({ year: 2026, month: 2, day: 28 });
    expect(addMonths({ year: 2026, month: 12, day: 6 }, 1)).toEqual({ year: 2027, month: 1, day: 6 });
    expect(addMonths({ year: 2026, month: 1, day: 6 }, -1)).toEqual({ year: 2025, month: 12, day: 6 });
  });
});
