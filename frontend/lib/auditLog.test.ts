// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { describe, expect, test } from "bun:test";
import { auditDateRange, formatChangeValue, formatChanges, formatTarget } from "./auditLog";
import { localDayStartUtcIso, toUtcIso } from "./datetime";

describe("change values", () => {
  test("null and undefined are a dash", () => {
    expect(formatChangeValue(null)).toBe("—");
    expect(formatChangeValue(undefined)).toBe("—");
  });

  test("scalars are text, objects and arrays are JSON", () => {
    expect(formatChangeValue("Acme")).toBe("Acme");
    expect(formatChangeValue("")).toBe('""');
    expect(formatChangeValue(5)).toBe("5");
    expect(formatChangeValue(false)).toBe("false");
    expect(formatChangeValue({ a: 1 })).toBe('{"a":1}');
    expect(formatChangeValue([1, "x"])).toBe('[1,"x"]');
  });

  test("long values are cut", () => {
    const out = formatChangeValue("x".repeat(200));
    expect(out.length).toBe(80);
    expect(out.endsWith("…")).toBe(true);
  });
});

describe("change lists", () => {
  test("field: before → after", () => {
    expect(formatChanges({ name: { before: "Acme", after: "Acme Ltd" }, note: { before: null, after: 3 } })).toEqual([
      { field: "name", text: "name: Acme → Acme Ltd", hidden: false },
      { field: "note", text: "note: — → 3", hidden: false },
    ]);
  });

  test("redacted values are shown as changed (hidden)", () => {
    expect(formatChanges({ password: { before: "[REDACTED]", after: "[REDACTED]" } })).toEqual([
      { field: "password", text: "password: changed (hidden)", hidden: true },
    ]);
    expect(formatChanges({ secret: { before: null, after: "[REDACTED]" } })[0]?.hidden).toBe(true);
  });

  test("a move between organisations hides only the other org's side", () => {
    expect(formatChanges({ targetUrl: { before: "[REDACTED]", after: "https://b.example" } })).toEqual([
      { field: "targetUrl", text: "targetUrl: (hidden) → https://b.example", hidden: true },
    ]);
    expect(formatChanges({ name: { before: "orders", after: "[REDACTED]" } })[0]?.text).toBe("name: orders → (hidden)");
  });

  test("no changes gives an empty list", () => {
    expect(formatChanges(null)).toEqual([]);
    expect(formatChanges(undefined)).toEqual([]);
    expect(formatChanges({})).toEqual([]);
  });

  test("target", () => {
    expect(formatTarget("user", 12)).toBe("user #12");
    expect(formatTarget("session", null)).toBe("session");
  });
});

describe("filter dates", () => {
  test("blank or incomplete fields are not applied", () => {
    expect(auditDateRange("", "")).toEqual({});
    expect(auditDateRange("2026-1", "2026-12-0")).toEqual({});
  });

  test("From is the local day start, To the start of the next local day, as UTC Z", () => {
    const range = auditDateRange("2026-03-31", "2026-03-31");
    expect(range.from).toBe(localDayStartUtcIso("2026-03-31"));
    expect(range.to).toBe(localDayStartUtcIso("2026-04-01"));
    expect(range.from).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(new Date(range.to!).getTime() - new Date(range.from!).getTime()).toBe(
      new Date(2026, 3, 1).getTime() - new Date(2026, 2, 31).getTime(),
    );
    expect(range.from).toBe(toUtcIso(new Date(2026, 2, 31)));
  });

  test("To rolls over month and year ends", () => {
    expect(auditDateRange("", "2026-12-31").to).toBe(toUtcIso(new Date(2027, 0, 1)));
    expect(auditDateRange("", "2026-12-31").from).toBeUndefined();
  });

  test("From after To is an error", () => {
    expect(auditDateRange("2026-05-02", "2026-05-01").error).toBe("From must be on or before To.");
  });
});
