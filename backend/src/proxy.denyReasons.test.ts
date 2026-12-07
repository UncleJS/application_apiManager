// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
/**
 * Every deny reason the gateway records must be seeded in `deny_reasons`;
 * logAccess throws on an unknown code (a NULL reason would count as allowed).
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DENY_REASON_CODES } from "./proxy";

const MIGRATIONS_DIR = join(import.meta.dir, "db", "migrations");

function seededDenyReasons(): Set<string> {
  const codes = new Set<string>();
  for (const file of readdirSync(MIGRATIONS_DIR).filter((name) => name.endsWith(".sql"))) {
    const text = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
    for (const statement of text.split(";")) {
      if (!/INSERT\s+(IGNORE\s+)?INTO\s+deny_reasons/i.test(statement)) {
        continue;
      }
      for (const match of statement.matchAll(/\(\s*'([A-Z0-9_]+)'/g)) {
        codes.add(match[1]);
      }
    }
  }
  return codes;
}

function codesInProxySource(): Set<string> {
  const source = readFileSync(join(import.meta.dir, "proxy.ts"), "utf8");
  return new Set([...source.matchAll(/(?:reason:\s*|deny\()\{\s*code:\s*"([A-Z0-9_]+)"/g)].map((match) => match[1]));
}

describe("deny reasons", () => {
  const seeded = seededDenyReasons();

  test("the migrations seed some reasons (parser sanity)", () => {
    expect(seeded.has("AUTH_REQUIRED")).toBe(true);
  });

  test.each([...DENY_REASON_CODES])("%s is seeded", (code) => {
    expect(seeded.has(code)).toBe(true);
  });

  test("every reason code literal in proxy.ts is listed in DENY_REASON_CODES", () => {
    const literals = codesInProxySource();
    expect(literals.size).toBeGreaterThan(5);
    const listed = new Set<string>(DENY_REASON_CODES);
    expect([...literals].filter((code) => !listed.has(code))).toEqual([]);
  });
});
