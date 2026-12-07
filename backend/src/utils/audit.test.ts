// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { describe, expect, test } from "bun:test";
import { AUDIT_VALUE_MAX_CHARS, auditChanges, auditChangesJson, splitOrgMoveChanges, auditValue, sanitizeAuditMetadata } from "./audit";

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

describe("auditChanges", () => {
  test("keeps only the fields whose value changed", () => {
    expect(
      auditChanges(
        { name: "Acme", status: "active", isPublic: false },
        { name: "Acme Ltd", status: "active", isPublic: true }
      )
    ).toEqual({ name: { before: "Acme", after: "Acme Ltd" }, isPublic: { before: false, after: true } });
  });

  test("a create has before null, a delete after null", () => {
    expect(auditChanges(null, { userId: 3, apiId: 4 })).toEqual({
      userId: { before: null, after: 3 },
      apiId: { before: null, after: 4 }
    });
    expect(auditChanges({ userId: 3 }, null)).toEqual({ userId: { before: 3, after: null } });
  });

  test("nothing changed gives an empty object", () => {
    expect(auditChanges({ name: "a", n: 1 }, { name: "a", n: 1 })).toEqual({});
  });

  test("secret fields are marked changed, never stored", () => {
    const changes = auditChanges(
      { passwordHash: "$argon2id$old", token: null, clientSecret: "s1" },
      { passwordHash: "$argon2id$new", token: "tok", clientSecret: "s1" }
    );
    expect(changes).toEqual({
      passwordHash: { before: "[REDACTED]", after: "[REDACTED]" },
      token: { before: null, after: "[REDACTED]" }
    });
    expect(JSON.stringify(changes)).not.toContain("argon2");
  });

  test("dates become ISO 8601 with Z, so equal instants compare equal", () => {
    const at = new Date("2026-12-07T10:00:00Z");
    expect(auditChanges({ revokedUtc: null }, { revokedUtc: at })).toEqual({
      revokedUtc: { before: null, after: "2026-12-07T10:00:00.000Z" }
    });
    expect(auditChanges({ at }, { at: new Date(at.getTime()) })).toEqual({});
  });

  test("undefined counts as null; arrays compare by content", () => {
    expect(auditChanges({ note: undefined }, { note: null })).toEqual({});
    expect(auditChanges({ apiIds: [1, 2] }, { apiIds: [1, 2] })).toEqual({});
    expect(auditChanges({ apiIds: [1] }, { apiIds: [1, 2] })).toEqual({ apiIds: { before: [1], after: [1, 2] } });
  });

  test("long values are cut", () => {
    const value = auditValue("x".repeat(AUDIT_VALUE_MAX_CHARS + 10)) as string;
    expect(value.length).toBe(AUDIT_VALUE_MAX_CHARS + 1);
    expect(value.endsWith("…")).toBe(true);
  });
});

describe("auditChangesJson", () => {
  test("null when the action records no changes", () => {
    expect(auditChangesJson(null)).toBeNull();
    expect(auditChangesJson(undefined)).toBeNull();
  });

  test("very wide changes keep the field names only", () => {
    const changes = Object.fromEntries(
      Array.from({ length: 80 }, (_, i) => [`field${i}`, { before: "a".repeat(400), after: "b".repeat(400) }])
    );
    const json = auditChangesJson(changes) as string;
    expect(json.length).toBeLessThan(16_000);
    expect(JSON.parse(json).field79).toEqual({ before: "[TRUNCATED]", after: "[TRUNCATED]" });
  });
});

describe("splitOrgMoveChanges", () => {
  test("each org sees only its own side of a move", () => {
    const { source, destination } = splitOrgMoveChanges({
      organizationId: { before: 2, after: 3 },
      targetUrl: { before: "https://a.example", after: "https://b.example" },
      note: { before: null, after: "x" }
    });
    expect(source).toEqual({
      organizationId: { before: 2, after: 3 },
      targetUrl: { before: "https://a.example", after: "[REDACTED]" },
      note: { before: null, after: "[REDACTED]" }
    });
    expect(destination).toEqual({
      organizationId: { before: 2, after: 3 },
      targetUrl: { before: "[REDACTED]", after: "https://b.example" },
      note: { before: null, after: "x" }
    });
  });
});
