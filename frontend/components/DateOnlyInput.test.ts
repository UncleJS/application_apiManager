// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { describe, expect, test } from "bun:test";
import { dateOnlyError, sanitizeDateOnlyInput } from "./DateOnlyInput";

describe("DateOnlyInput", () => {
  test("formats typed digits as yyyy-MM-dd", () => {
    expect(sanitizeDateOnlyInput("20260405")).toBe("2026-04-05");
    expect(sanitizeDateOnlyInput("2026-04")).toBe("2026-04");
  });

  test("drops non-digits and caps length", () => {
    expect(sanitizeDateOnlyInput("2026/04/05abc")).toBe("2026-04-05");
    expect(sanitizeDateOnlyInput("202604051234")).toBe("2026-04-05");
  });

  test("validates strictly", () => {
    expect(dateOnlyError("")).toBe("");
    expect(dateOnlyError("2026-04-05")).toBe("");
    expect(dateOnlyError("2026-02-30")).toContain("yyyy-MM-dd");
    expect(dateOnlyError("2026-04")).toContain("yyyy-MM-dd");
    expect(dateOnlyError("2026-13-01")).toContain("yyyy-MM-dd");
  });
});
