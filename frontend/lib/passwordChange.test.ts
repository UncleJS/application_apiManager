// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { describe, expect, test } from "bun:test";
import { RequestError } from "./api";
import { classifyPasswordChangeError } from "./passwordChange";
import { errorReference, getErrorMessage, withReference } from "./page-utils";

const err = (status: number, code?: string, extra: { requestId?: string; retryAfterSeconds?: number } = {}, message = "x") =>
  new RequestError(message, status, code, extra);

describe("classifyPasswordChangeError", () => {
  test("a wrong current password goes on the current field", () => {
    expect(classifyPasswordChangeError(err(401, "INVALID_CREDENTIALS"))).toEqual({
      kind: "field",
      field: "current",
      message: "The current password is incorrect.",
    });
  });

  test("SESSION_REVOKED signs out with the revoked reason", () => {
    expect(classifyPasswordChangeError(err(401, "SESSION_REVOKED"))).toEqual({ kind: "signed-out", reason: "revoked" });
  });

  test("any other 401 means the session expired", () => {
    expect(classifyPasswordChangeError(err(401, "AUTH_REQUIRED"))).toEqual({ kind: "signed-out", reason: "expired" });
  });

  test("an archived user is signed out", () => {
    expect(classifyPasswordChangeError(err(403, "USER_ARCHIVED"))).toEqual({ kind: "signed-out", reason: "archived" });
  });

  test("a user of an archived organization is signed out", () => {
    expect(classifyPasswordChangeError(err(403, "ORG_ARCHIVED"))).toEqual({ kind: "signed-out", reason: "org-archived" });
  });

  test("unchanged and too long go on the new password field", () => {
    expect(classifyPasswordChangeError(err(400, "PASSWORD_UNCHANGED"))).toMatchObject({ kind: "field", field: "next" });
    expect(
      classifyPasswordChangeError(err(400, "PASSWORD_TOO_LONG", {}, "Password must be at most 72 bytes"))
    ).toEqual({ kind: "field", field: "next", message: "Password must be at most 72 bytes" });
    expect(classifyPasswordChangeError(err(422, "VALIDATION"))).toMatchObject({ kind: "field", field: "next" });
  });

  test("429 uses Retry-After, with a fallback", () => {
    expect(classifyPasswordChangeError(err(429, "RATE_LIMITED", { retryAfterSeconds: 42 }))).toEqual({
      kind: "rate-limited",
      seconds: 42,
    });
    expect(classifyPasswordChangeError(err(429, "RATE_LIMITED"))).toEqual({ kind: "rate-limited", seconds: 60 });
  });

  test("a server error keeps its reference", () => {
    expect(
      classifyPasswordChangeError(err(500, "INTERNAL_ERROR", { requestId: "abc-123" }, "Internal server error"))
    ).toEqual({ kind: "form", message: "Internal server error. Reference: abc-123" });
  });

  test("a network failure is a form error", () => {
    expect(classifyPasswordChangeError(new TypeError("Failed to fetch"))).toMatchObject({ kind: "form" });
  });
});

describe("request references", () => {
  test("withReference appends the id after the sentence", () => {
    const e = err(500, "INTERNAL_ERROR", { requestId: "r-1" });
    expect(withReference("Failed to load users", e)).toBe("Failed to load users. Reference: r-1");
    expect(withReference("Something broke.", e)).toBe("Something broke. Reference: r-1");
  });

  test("no reference without a request id", () => {
    expect(errorReference(err(500))).toBeNull();
    expect(withReference("Failed", err(500))).toBe("Failed");
    expect(errorReference(new Error("x"))).toBeNull();
  });

  test("getErrorMessage includes the reference", () => {
    expect(getErrorMessage(err(503, undefined, { requestId: "r-2" }, "Service Unavailable"), "fallback")).toBe(
      "Service Unavailable. Reference: r-2"
    );
    expect(getErrorMessage("nope", "fallback")).toBe("fallback");
  });
});
