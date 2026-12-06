// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { describe, expect, test } from "bun:test";
import { defaultTokenTtl, tokenExpiresAt, tokenStateOf, tokenTtlLabel, tokenTtlOptions } from "./gatewayTokens";

describe("token lifetimes", () => {
  test("options stop at the server maximum, which is always offered", () => {
    expect(tokenTtlOptions(90)).toEqual([7, 30, 60, 90]);
    expect(tokenTtlOptions(45)).toEqual([7, 30, 45]);
    expect(tokenTtlOptions(3)).toEqual([3]);
    expect(tokenTtlOptions(400)).toEqual([7, 30, 60, 90, 180, 365, 400]);
  });

  test("the default is 30 days, or the maximum when shorter", () => {
    expect(defaultTokenTtl(90)).toBe(30);
    expect(defaultTokenTtl(10)).toBe(10);
  });

  test("the expiry is UTC ISO 8601 with Z", () => {
    expect(tokenExpiresAt(30, new Date("2026-11-08T14:05:09.123Z"))).toBe("2026-12-08T14:05:09Z");
  });

  test("labels", () => {
    expect(tokenTtlLabel(1)).toBe("1 day");
    expect(tokenTtlLabel(30)).toBe("30 days");
    expect(tokenTtlLabel(365)).toBe("1 year");
  });
});

describe("tokenStateOf", () => {
  const now = new Date("2026-11-08T14:05:09Z");
  test("revoked wins, then expired by time, else active", () => {
    expect(tokenStateOf({ revoked_at_utc: "2026-11-01T00:00:00Z", expires_at_utc: "2026-12-01T00:00:00Z" }, now)).toBe("revoked");
    expect(tokenStateOf({ revoked_at_utc: null, expires_at_utc: "2026-11-08T14:05:09Z" }, now)).toBe("expired");
    expect(tokenStateOf({ revoked_at_utc: null, expires_at_utc: "2026-12-01T00:00:00Z" }, now)).toBe("active");
  });
});
