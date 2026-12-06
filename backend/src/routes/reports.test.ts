import { describe, expect, test } from "bun:test";
import { parseReportBound } from "./reports";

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
      process.env.TZ = before;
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
