// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { describe, expect, test } from "bun:test";
import { DateTime } from "luxon";
import { evaluateWindows, windowClock, type AccessWindowRow } from "./access";
import { DEFAULT_ACCESS_WINDOW_TZ, isValidIanaTimeZone } from "./config";

const SAST_TZ = DEFAULT_ACCESS_WINDOW_TZ;

// Helper: build a SAST DateTime for a given ISO weekday (1=Mon..7=Sun) + HH:mm.
function sastAt(weekday: number, hour: number, minute: number): DateTime {
  // 2026-06-08 is a Monday (weekday 1); offset to the requested weekday.
  const monday = DateTime.fromObject(
    { year: 2026, month: 6, day: 8, hour, minute },
    { zone: SAST_TZ }
  );
  return monday.plus({ days: weekday - 1 });
}

const MON = 1;
const TUE = 2;
const SUN = 7;

describe("evaluateWindows", () => {
  test("no windows → denied", () => {
    expect(evaluateWindows([], sastAt(MON, 12, 0))).toBe(false);
  });

  test("inside a same-day window → allowed", () => {
    const rows: AccessWindowRow[] = [
      { day_of_week: MON, start_time: "09:00", end_time: "17:00", is_active: 1 }
    ];
    expect(evaluateWindows(rows, sastAt(MON, 12, 0))).toBe(true);
  });

  test("before a same-day window opens → denied", () => {
    const rows: AccessWindowRow[] = [
      { day_of_week: MON, start_time: "09:00", end_time: "17:00", is_active: 1 }
    ];
    expect(evaluateWindows(rows, sastAt(MON, 8, 59))).toBe(false);
  });

  test("boundaries are inclusive (start and end minute) → allowed", () => {
    const rows: AccessWindowRow[] = [
      { day_of_week: MON, start_time: "09:00", end_time: "17:00", is_active: 1 }
    ];
    expect(evaluateWindows(rows, sastAt(MON, 9, 0))).toBe(true);
    expect(evaluateWindows(rows, sastAt(MON, 17, 0))).toBe(true);
  });

  test("after a same-day window closes → denied", () => {
    const rows: AccessWindowRow[] = [
      { day_of_week: MON, start_time: "09:00", end_time: "17:00", is_active: 1 }
    ];
    expect(evaluateWindows(rows, sastAt(MON, 17, 1))).toBe(false);
  });

  test("inactive window is ignored even when time matches → denied", () => {
    const rows: AccessWindowRow[] = [
      { day_of_week: MON, start_time: "09:00", end_time: "17:00", is_active: 0 }
    ];
    expect(evaluateWindows(rows, sastAt(MON, 12, 0))).toBe(false);
  });

  test("wrong day → denied", () => {
    const rows: AccessWindowRow[] = [
      { day_of_week: MON, start_time: "09:00", end_time: "17:00", is_active: 1 }
    ];
    expect(evaluateWindows(rows, sastAt(TUE, 12, 0))).toBe(false);
  });

  describe("midnight-spanning window (start > end, e.g. 22:00→02:00 on Monday)", () => {
    const rows: AccessWindowRow[] = [
      { day_of_week: MON, start_time: "22:00", end_time: "02:00", is_active: 1 }
    ];

    test("late Monday night (after start, same day) → allowed", () => {
      expect(evaluateWindows(rows, sastAt(MON, 23, 30))).toBe(true);
    });

    test("early Tuesday morning (before end, rolls over to next day) → allowed", () => {
      expect(evaluateWindows(rows, sastAt(TUE, 1, 0))).toBe(true);
    });

    test("Tuesday after the tail end closes → denied", () => {
      expect(evaluateWindows(rows, sastAt(TUE, 2, 1))).toBe(false);
    });

    test("Monday afternoon (gap before the window opens) → denied", () => {
      expect(evaluateWindows(rows, sastAt(MON, 12, 0))).toBe(false);
    });

    test("week wraps correctly: Sunday→Monday window, early Monday → allowed", () => {
      const wrap: AccessWindowRow[] = [
        { day_of_week: SUN, start_time: "23:00", end_time: "01:00", is_active: 1 }
      ];
      expect(evaluateWindows(wrap, sastAt(MON, 0, 30))).toBe(true);
    });
  });

  test("multiple windows: any active match → allowed", () => {
    const rows: AccessWindowRow[] = [
      { day_of_week: MON, start_time: "09:00", end_time: "10:00", is_active: 1 },
      { day_of_week: MON, start_time: "14:00", end_time: "15:00", is_active: 1 }
    ];
    expect(evaluateWindows(rows, sastAt(MON, 14, 30))).toBe(true);
    expect(evaluateWindows(rows, sastAt(MON, 11, 0))).toBe(false);
  });
});

// ── ACCESS_WINDOW_TZ: windows are evaluated in a configured IANA zone ─────────
describe("windowClock (access window time zone)", () => {
  const BERLIN = "Europe/Berlin";
  const utc = (iso: string) => DateTime.fromISO(iso, { zone: "utc" });
  const workday: AccessWindowRow[] = [{ day_of_week: MON, start_time: "09:00", end_time: "17:00", is_active: 1 }];

  test("the default zone is Africa/Johannesburg (UTC+2, no DST)", () => {
    expect(DEFAULT_ACCESS_WINDOW_TZ).toBe("Africa/Johannesburg");
    expect(windowClock(utc("2026-01-05T07:30:00Z"), SAST_TZ).toFormat("ccc HH:mm")).toBe("Mon 09:30");
    expect(windowClock(utc("2026-07-06T07:30:00Z"), SAST_TZ).toFormat("ccc HH:mm")).toBe("Mon 09:30");
  });

  test("the same UTC instant lands on a different local hour in summer and winter (Berlin)", () => {
    // 07:30 UTC is 08:30 CET in January (outside 09:00-17:00) but 09:30 CEST in July (inside).
    expect(evaluateWindows(workday, windowClock(utc("2026-01-05T07:30:00Z"), BERLIN))).toBe(false);
    expect(evaluateWindows(workday, windowClock(utc("2026-07-06T07:30:00Z"), BERLIN))).toBe(true);
    // In Johannesburg both are 09:30, so both are inside.
    expect(evaluateWindows(workday, windowClock(utc("2026-01-05T07:30:00Z"), SAST_TZ))).toBe(true);
    expect(evaluateWindows(workday, windowClock(utc("2026-07-06T07:30:00Z"), SAST_TZ))).toBe(true);
  });

  test("spring forward: 2026-03-29 02:00 CET jumps to 03:00 CEST", () => {
    expect(windowClock(utc("2026-03-29T00:59:00Z"), BERLIN).toFormat("ccc HH:mm ZZ")).toBe("Sun 01:59 +01:00");
    expect(windowClock(utc("2026-03-29T01:00:00Z"), BERLIN).toFormat("ccc HH:mm ZZ")).toBe("Sun 03:00 +02:00");
    const early: AccessWindowRow[] = [{ day_of_week: SUN, start_time: "03:00", end_time: "03:30", is_active: 1 }];
    expect(evaluateWindows(early, windowClock(utc("2026-03-29T00:59:00Z"), BERLIN))).toBe(false);
    expect(evaluateWindows(early, windowClock(utc("2026-03-29T01:15:00Z"), BERLIN))).toBe(true);
  });

  test("fall back: 02:30 local happens twice on 2026-10-25 and both are inside a 02:00-03:00 window", () => {
    const first = windowClock(utc("2026-10-25T00:30:00Z"), BERLIN);
    const second = windowClock(utc("2026-10-25T01:30:00Z"), BERLIN);
    expect(first.toFormat("HH:mm ZZ")).toBe("02:30 +02:00");
    expect(second.toFormat("HH:mm ZZ")).toBe("02:30 +01:00");
    const night: AccessWindowRow[] = [{ day_of_week: SUN, start_time: "02:00", end_time: "03:00", is_active: 1 }];
    expect(evaluateWindows(night, first)).toBe(true);
    expect(evaluateWindows(night, second)).toBe(true);
    expect(evaluateWindows(night, windowClock(utc("2026-10-25T02:30:00Z"), BERLIN))).toBe(false); // 03:30 CET
  });

  test("the result does not depend on the instant's own zone", () => {
    const instant = DateTime.fromISO("2026-07-06T09:30:00", { zone: "America/New_York" });
    expect(windowClock(instant, BERLIN).toFormat("ccc HH:mm")).toBe("Mon 15:30");
  });

  test("an invalid zone throws instead of silently using another zone", () => {
    expect(() => windowClock(utc("2026-07-06T07:30:00Z"), "Mars/Olympus_Mons")).toThrow();
  });
});

describe("isValidIanaTimeZone", () => {
  test.each(["Africa/Johannesburg", "Europe/Berlin", "America/New_York", "UTC"])("accepts %s", (zone) => {
    expect(isValidIanaTimeZone(zone)).toBe(true);
  });
  test.each(["", "Mars/Olympus_Mons", "+02:00", "-05:00", "2", "not a zone"])("refuses %p", (zone) => {
    expect(isValidIanaTimeZone(zone)).toBe(false);
  });
});
