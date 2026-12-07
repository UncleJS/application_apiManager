// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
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

  test("rejects years before 1000 (Date would map 0-99 to 19xx)", () => {
    expect(parsePlainDate("0099-01-01")).toBeNull();
    expect(parsePlainDate("0999-12-31")).toBeNull();
    expect(localDayStartUtcIso("0050-06-01")).toBeNull();
    expect(localDateTimeToUtcIso("0012-01-01 00:00:00")).toBeNull();
    expect(() => localDateRangeToUtc("0026-12-01", "")).toThrow("yyyy-MM-dd");
    expect(localDayStartUtcIso("1000-01-01")).toBe("1000-01-01T04:56:02Z"); // New York LMT
  });

  test("a fall-back day is 25 hours long", () => {
    // New York falls back at 02:00 on 2026-11-01.
    expect(localDayStartUtcIso("2026-11-01")).toBe("2026-11-01T04:00:00Z");
    expect(localDayEndUtcIso("2026-11-01")).toBe("2026-11-02T04:59:59Z");
  });
});

describe("DST at midnight", () => {
  const withZone = (zone: string, fn: () => void) => {
    const saved = process.env.TZ;
    process.env.TZ = zone;
    try {
      fn();
    } finally {
      process.env.TZ = saved;
    }
  };

  test("end of day when clocks fall back at midnight", () => {
    // Santiago: 2026-04-04 24:00 -03 becomes 23:00 -04, so 23:00-23:59 runs
    // twice. The day ends at the next day's start (04:00Z) minus 1 s, not at
    // the first 23:59:59 (02:59:59Z).
    withZone("America/Santiago", () => {
      expect(localDayStartUtcIso("2026-04-04")).toBe("2026-04-04T03:00:00Z");
      expect(localDayEndUtcIso("2026-04-04")).toBe("2026-04-05T03:59:59Z");
    });
  });

  test("start of day when clocks spring forward at midnight", () => {
    // Santiago: 2026-09-06 00:00 -04 becomes 01:00 -03.
    withZone("America/Santiago", () => {
      expect(localDayStartUtcIso("2026-09-06")).toBe("2026-09-06T04:00:00Z");
      expect(localDayEndUtcIso("2026-09-05")).toBe("2026-09-06T03:59:59Z");
    });
  });

  test("a skipped day is an error, not a dropped boundary", () => {
    // Samoa skipped 2011-12-30 entirely.
    withZone("Pacific/Apia", () => {
      expect(localDayStartUtcIso("2011-12-30")).toBeNull();
      expect(localDayEndUtcIso("2011-12-30")).toBeNull();
      expect(() => localDateRangeToUtc("2011-12-30", "2011-12-31")).toThrow("does not exist");
      expect(() => localDateRangeToUtc("2011-12-01", "2011-12-30")).toThrow("does not exist");
      // The day before still ends at its own 23:59:59.
      expect(localDayEndUtcIso("2011-12-29")).toBe("2011-12-30T09:59:59Z");
    });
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
