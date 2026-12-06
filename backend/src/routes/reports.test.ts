// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { describe, expect, test } from "bun:test";
import { DateTime } from "luxon";
import { parseReportBound, resolveRange } from "./reports";

const iso = (value: ReturnType<typeof parseReportBound>) => value?.toUTC().toISO() ?? null;

describe("parseReportBound", () => {
  test("a date-only value is a whole UTC day", () => {
    expect(iso(parseReportBound("2026-12-06", "start"))).toBe("2026-12-06T00:00:00.000Z");
    expect(iso(parseReportBound("2026-12-06", "end"))).toBe("2026-12-06T23:59:59.999Z");
  });

  test("a Z instant is used as is", () => {
    // A viewer in Africa/Johannesburg (UTC+2) asking for 2026-12-06 local.
    expect(iso(parseReportBound("2026-12-05T22:00:00.000Z", "start"))).toBe("2026-12-05T22:00:00.000Z");
    expect(iso(parseReportBound("2026-12-06T21:59:59.999Z", "end"))).toBe("2026-12-06T21:59:59.999Z");
    expect(iso(parseReportBound("2026-12-06T10:15Z", "start"))).toBe("2026-12-06T10:15:00.000Z");
  });

  test("an offset instant is converted to UTC", () => {
    expect(iso(parseReportBound("2026-12-06T00:00:00+02:00", "start"))).toBe("2026-12-05T22:00:00.000Z");
    expect(iso(parseReportBound("2026-07-01T00:00:00-04:00", "end"))).toBe("2026-07-01T04:00:00.000Z");
  });

  test("the process time zone does not matter", () => {
    const before = process.env.TZ;
    process.env.TZ = "America/New_York";
    try {
      expect(iso(parseReportBound("2026-12-06", "start"))).toBe("2026-12-06T00:00:00.000Z");
      expect(iso(parseReportBound("2026-12-06T05:00:00Z", "start"))).toBe("2026-12-06T05:00:00.000Z");
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });

  test.each([
    "2026-12-06T10:00:00", // no zone: ambiguous
    "2026-13-01",
    "2026-02-30",
    "06/12/2026",
    "yesterday",
    "",
    "2026-12-06T25:00:00Z"
  ])("refuses %p", (value) => {
    expect(parseReportBound(value, "start")).toBeNull();
  });
});

describe("resolveRange", () => {
  const fallback = {
    start: DateTime.fromISO("2026-11-30T00:00:00Z", { zone: "utc" }),
    end: DateTime.fromISO("2026-12-06T23:59:59.999Z", { zone: "utc" })
  };
  const range = (from?: string, to?: string) => {
    const r = resolveRange({ from, to }, fallback);
    if ("error" in r && r.error) return { error: r.error.message };
    return { start: r.start?.toUTC().toISO(), end: r.end?.toUTC().toISO() };
  };

  test("no bounds: the fallback range", () => {
    expect(range()).toEqual({ start: "2026-11-30T00:00:00.000Z", end: "2026-12-06T23:59:59.999Z" });
  });

  test("a date-only to alone is that UTC day", () => {
    expect(range(undefined, "2026-12-03")).toEqual({ start: "2026-12-03T00:00:00.000Z", end: "2026-12-03T23:59:59.999Z" });
  });

  test("an instant to alone needs from", () => {
    expect(range(undefined, "2026-12-06T21:59:59Z")).toEqual({ error: "from is required when to is an ISO 8601 instant" });
    expect(range(undefined, "2026-12-06T23:59:59+02:00")).toEqual({ error: "from is required when to is an ISO 8601 instant" });
  });

  test("an instant to with from is used as sent", () => {
    expect(range("2026-12-05T22:00:00Z", "2026-12-06T21:59:59Z")).toEqual({
      start: "2026-12-05T22:00:00.000Z",
      end: "2026-12-06T21:59:59.000Z"
    });
  });

  test("from after to is refused", () => {
    expect(range("2026-12-07", "2026-12-06")).toEqual({ error: "from must be before to" });
  });
});
