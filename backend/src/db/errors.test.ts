// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { describe, expect, test } from "bun:test";
import { DrizzleQueryError } from "drizzle-orm";
import { dbErrorMessage, isDuplicateEntryError, loggableError, unwrapDbError } from "./errors";

const HASH = "$2b$12$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ01234";
const driverError = (code: string) => Object.assign(new Error("Duplicate entry 'x' for key 'username'"), { code });
const wrapped = (code = "ER_DUP_ENTRY") =>
  new DrizzleQueryError("UPDATE users SET password_hash = ? WHERE id = ?", [HASH, "10.0.0.7"], driverError(code));

describe("database error helpers", () => {
  test("the wrapper carries the parameters (why it must not be logged)", () => {
    expect(wrapped().message).toContain("params:");
    expect(wrapped().message).toContain(HASH);
  });

  test("duplicate entry is found wrapped and unwrapped", () => {
    expect(isDuplicateEntryError(wrapped())).toBe(true);
    expect(isDuplicateEntryError(driverError("ER_DUP_ENTRY"))).toBe(true);
    expect(isDuplicateEntryError(wrapped("ER_LOCK_DEADLOCK"))).toBe(false);
    expect(isDuplicateEntryError(new Error("x"))).toBe(false);
    expect(isDuplicateEntryError(null)).toBe(false);
  });

  test("unwrap returns the driver error", () => {
    const inner = driverError("ER_X");
    expect(unwrapDbError(new DrizzleQueryError("q", [], inner))).toBe(inner);
    expect(unwrapDbError("plain")).toBe("plain");
  });

  test("logged text has no SQL parameters, hashes or client IPs", () => {
    const text = dbErrorMessage(wrapped());
    expect(text).toContain("ER_DUP_ENTRY");
    expect(text).not.toContain("params:");
    expect(text).not.toContain("$2");
    expect(text).not.toContain("10.0.0.7");
    expect(text).not.toContain("Failed query");
  });

  test("a wrapper without a cause message still logs no parameters", () => {
    const text = dbErrorMessage(new DrizzleQueryError("q", [HASH], undefined as unknown as Error));
    expect(text).not.toContain("$2");
    expect(text).not.toContain("params:");
  });

  test("console.error gets redacted text for a DrizzleQueryError and other errors as-is", () => {
    const seen: unknown[][] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => { seen.push(args); };
    try {
      console.error("admin error", loggableError(wrapped()));
      const plain = new Error("boom");
      console.error("admin error", loggableError(plain));
      expect(JSON.stringify(seen[0])).not.toContain("$2");
      expect(String(seen[0][1])).not.toContain("params:");
      expect(seen[1][1]).toBe(plain);
    } finally {
      console.error = original;
    }
  });
});
