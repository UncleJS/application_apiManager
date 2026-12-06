// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { describe, expect, test } from "bun:test";
import { unlinkSync, writeFileSync } from "node:fs";
import { assertSeedAllowed, assertSeedPassword } from "./seedGuard";

describe("seed guard", () => {
  test("refuses production", () => {
    expect(() => assertSeedAllowed({ NODE_ENV: "production" })).toThrow(/production/);
  });

  test("allows a one-shot production seed", () => {
    expect(() => assertSeedAllowed({ NODE_ENV: "production", ALLOW_SEED: "true" })).not.toThrow();
  });

  test("refuses a known default password", () => {
    expect(() => assertSeedPassword({ NODE_ENV: "development", SEED_USER_PASSWORD: "010203!@" })).toThrow(/non-default/);
    expect(() => assertSeedPassword({ NODE_ENV: "development" })).toThrow(/non-default/);
  });

  test("falls back to the bootstrap password from a secret file", () => {
    const file = `${process.env.TMPDIR ?? "/tmp"}/seed-guard-${process.pid}.txt`;
    writeFileSync(file, "from-a-secret-file\n");
    try {
      expect(assertSeedPassword({ NODE_ENV: "development", BOOTSTRAP_ADMIN_PASSWORD_FILE: file })).toBe("from-a-secret-file");
    } finally {
      unlinkSync(file);
    }
  });

  test("accepts a unique password outside production", () => {
    expect(assertSeedPassword({ NODE_ENV: "development", SEED_USER_PASSWORD: "a-unique-seed-password" })).toBe(
      "a-unique-seed-password"
    );
  });
});
