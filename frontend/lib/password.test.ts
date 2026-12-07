// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { describe, expect, test } from "bun:test";
import {
  firstErrorField,
  MAX_PASSWORD_BYTES,
  MAX_VERIFY_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  newPasswordError,
  parseRetryAfter,
  passwordByteLength,
  retryMessage,
  validatePasswordChange,
} from "./password";

const GOOD = "correct horse battery";

describe("passwordByteLength", () => {
  test("counts UTF-8 bytes, not characters", () => {
    expect(passwordByteLength("abc")).toBe(3);
    expect(passwordByteLength("é")).toBe(2);
    expect(passwordByteLength("€")).toBe(3);
    expect(passwordByteLength("😀")).toBe(4);
  });
});

describe("newPasswordError", () => {
  test("matches the backend minimum of 12 characters", () => {
    expect(MIN_PASSWORD_LENGTH).toBe(12);
    expect(newPasswordError("a".repeat(11))).toContain("at least 12 characters");
    expect(newPasswordError("a".repeat(12))).toBeNull();
  });

  test("allows exactly 72 bytes and rejects 73", () => {
    expect(MAX_PASSWORD_BYTES).toBe(72);
    expect(newPasswordError("a".repeat(72))).toBeNull();
    expect(newPasswordError("a".repeat(73))).toContain("at most 72 bytes");
  });

  test("measures multibyte characters in bytes", () => {
    // 24 emoji: 24 characters but 96 bytes.
    const emoji = "😀".repeat(24);
    expect(newPasswordError(emoji)).toBe("The new password must be at most 72 bytes; it is 96 bytes.");
    // 36 "é": 72 bytes, allowed.
    expect(newPasswordError("é".repeat(36))).toBeNull();
    expect(newPasswordError("é".repeat(37))).not.toBeNull();
  });
});

describe("validatePasswordChange", () => {
  test("passes a valid change", () => {
    expect(validatePasswordChange({ current: "old password!", next: GOOD, confirm: GOOD })).toEqual({});
  });

  test("requires every field", () => {
    const errors = validatePasswordChange({ current: "", next: "", confirm: "" });
    expect(Object.keys(errors).sort()).toEqual(["confirm", "current", "next"]);
    expect(firstErrorField(errors)).toBe("current");
  });

  test("rejects a confirmation that does not match", () => {
    const errors = validatePasswordChange({ current: "old password!", next: GOOD, confirm: `${GOOD}x` });
    expect(errors).toEqual({ confirm: "The passwords do not match." });
    expect(firstErrorField(errors)).toBe("confirm");
  });

  test("rejects an unchanged password, like the backend's PASSWORD_UNCHANGED", () => {
    const errors = validatePasswordChange({ current: GOOD, next: GOOD, confirm: GOOD });
    expect(errors.next).toBe("The new password must differ from the current one.");
  });

  test("rejects a current password over the backend's verify limit", () => {
    const errors = validatePasswordChange({
      current: "a".repeat(MAX_VERIFY_PASSWORD_LENGTH + 1),
      next: GOOD,
      confirm: GOOD,
    });
    expect(errors.current).toContain(String(MAX_VERIFY_PASSWORD_LENGTH));
  });

  test("reports a too long new password on the new field", () => {
    const long = "a".repeat(73);
    const errors = validatePasswordChange({ current: "old password!", next: long, confirm: long });
    expect(firstErrorField(errors)).toBe("next");
  });
});

describe("parseRetryAfter", () => {
  test("reads delta seconds", () => {
    expect(parseRetryAfter("30")).toBe(30);
    expect(parseRetryAfter(" 5 ")).toBe(5);
  });

  test("reads an HTTP date relative to now", () => {
    const now = Date.parse("2026-12-06T10:00:00Z");
    expect(parseRetryAfter("Sun, 06 Dec 2026 10:00:45 GMT", now)).toBe(45);
    expect(parseRetryAfter("Sun, 06 Dec 2026 09:00:00 GMT", now)).toBe(0);
  });

  test("returns null when missing or unparsable", () => {
    expect(parseRetryAfter(null)).toBeNull();
    expect(parseRetryAfter(undefined)).toBeNull();
    expect(parseRetryAfter("soon")).toBeNull();
  });
});

describe("retryMessage", () => {
  test("says how many whole seconds to wait, at least 1", () => {
    expect(retryMessage(30)).toBe("Too many attempts, try again in 30 s.");
    expect(retryMessage(0.2)).toBe("Too many attempts, try again in 1 s.");
    expect(retryMessage(0)).toBe("Too many attempts, try again in 1 s.");
  });
});
