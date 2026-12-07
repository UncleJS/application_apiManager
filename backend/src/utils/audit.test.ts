// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { describe, expect, test } from "bun:test";
import { sanitizeAuditMetadata } from "./audit";

describe("sanitizeAuditMetadata", () => {
  test("redacts password-like keys", () => {
    expect(
      sanitizeAuditMetadata({
        username: "alice",
        password: "secret",
        newPassword: "new-secret"
      })
    ).toEqual({
      username: "alice",
      password: "[REDACTED]",
      newPassword: "[REDACTED]"
    });
  });
});
