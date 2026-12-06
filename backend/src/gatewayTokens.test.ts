// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { describe, expect, test } from "bun:test";
import { DateTime } from "luxon";
import {
  checkGatewayToken,
  gatewayTokenHashMatches,
  gatewayTokenPrefix,
  generateGatewayToken,
  hashGatewayToken,
  intersectScopes,
  isGatewayTokenFormat,
  ownerCanReach,
  resolveTokenExpiry,
  resolveTokenTtl,
  EXPIRY_CLAMP_MINUTES,
  shouldTouchToken,
  tokenState,
  type GatewayTokenRecord
} from "./gatewayTokens";
import { generateSessionToken } from "./sessions";

const NOW = DateTime.fromISO("2026-11-08T14:05:09Z", { zone: "utc" });

function record(overrides: Partial<GatewayTokenRecord> = {}): GatewayTokenRecord {
  return {
    id: 7,
    user_id: 3,
    organization_id: 2,
    token_hash: "",
    expires_utc: "2026-12-01 00:00:00",
    revoked_utc: null,
    last_used_utc: null,
    username: "alice",
    role: "user",
    status: "active",
    user_organization_id: 2,
    organization_status: "active",
    must_change_password: 0,
    ...overrides
  };
}

describe("token format and hashing", () => {
  test("a generated token has the scheme, a 12-hex prefix and a 43-char secret", () => {
    const { token, prefix, hash } = generateGatewayToken();
    expect(token).toMatch(/^amgw_[0-9a-f]{12}_[A-Za-z0-9_-]{43}$/);
    expect(gatewayTokenPrefix(token)).toBe(prefix);
    expect(token.startsWith(`${prefix}_`)).toBe(true);
    expect(isGatewayTokenFormat(token)).toBe(true);
    expect(hash).toBe(hashGatewayToken(token));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    // The hash is not the token and does not contain the secret.
    expect(hash.includes(token.slice(18))).toBe(false);
  });

  test("two tokens differ", () => {
    expect(generateGatewayToken().token).not.toBe(generateGatewayToken().token);
  });

  test("the hash matches only the exact token", () => {
    const { token, hash } = generateGatewayToken();
    expect(gatewayTokenHashMatches(token, hash)).toBe(true);
    expect(gatewayTokenHashMatches(`${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`, hash)).toBe(false);
    expect(gatewayTokenHashMatches(token, "abc")).toBe(false);
    expect(gatewayTokenHashMatches(token, "")).toBe(false);
  });

  test("malformed tokens have no prefix", () => {
    expect(gatewayTokenPrefix("amgw_123")).toBeNull();
    expect(gatewayTokenPrefix("amgw_ABCDEF012345_" + "a".repeat(43))).toBeNull();
    expect(gatewayTokenPrefix("amgw_0123456789ab_" + "a".repeat(42))).toBeNull();
    expect(gatewayTokenPrefix("x" + generateGatewayToken().token)).toBeNull();
  });

  test("session tokens are never in the gateway token format", () => {
    for (let i = 0; i < 200; i += 1) {
      expect(isGatewayTokenFormat(generateSessionToken())).toBe(false);
    }
  });
});

describe("resolveTokenExpiry", () => {
  test("accepts a future instant within the maximum, normalised to UTC", () => {
    const result = resolveTokenExpiry("2026-11-10T16:05:09+02:00", 90, NOW);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.expires.toISO()).toBe("2026-11-10T14:05:09.000Z");
    }
  });

  test("refuses past, too-far, zone-less and garbage values", () => {
    expect(resolveTokenExpiry("2026-11-08T14:05:09Z", 90, NOW).ok).toBe(false);
    expect(resolveTokenExpiry("2026-01-01T00:00:00Z", 90, NOW).ok).toBe(false);
    expect(resolveTokenExpiry(NOW.plus({ days: 91 }).toISO() ?? "", 90, NOW).ok).toBe(false);
    expect(resolveTokenExpiry(NOW.plus({ days: 90 }).toISO() ?? "", 90, NOW).ok).toBe(true);
    expect(resolveTokenExpiry("2026-11-10T14:05:09", 90, NOW).ok).toBe(false);
    expect(resolveTokenExpiry("tomorrow", 90, NOW).ok).toBe(false);
  });

  test("clamps an expiry a few minutes past the maximum (fast client clock)", () => {
    const max = NOW.plus({ days: 90 });
    const slightlyOver = resolveTokenExpiry(max.plus({ minutes: 4 }).toISO() ?? "", 90, NOW);
    expect(slightlyOver).toEqual({ ok: true, expires: max });
    const atSlack = resolveTokenExpiry(max.plus({ minutes: EXPIRY_CLAMP_MINUTES }).toISO() ?? "", 90, NOW);
    expect(atSlack.ok).toBe(true);
    expect(resolveTokenExpiry(max.plus({ minutes: EXPIRY_CLAMP_MINUTES, seconds: 1 }).toISO() ?? "", 90, NOW).ok).toBe(false);
  });
});

describe("resolveTokenTtl", () => {
  test("adds whole days to the server clock", () => {
    const result = resolveTokenTtl(30, 90, NOW);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.expires.toISO()).toBe(NOW.plus({ days: 30 }).toISO());
    }
    expect(resolveTokenTtl(90, 90, NOW).ok).toBe(true);
  });

  test("refuses zero, fractions and anything over the maximum", () => {
    expect(resolveTokenTtl(0, 90, NOW).ok).toBe(false);
    expect(resolveTokenTtl(1.5, 90, NOW).ok).toBe(false);
    expect(resolveTokenTtl(91, 90, NOW).ok).toBe(false);
  });
});

describe("checkGatewayToken", () => {
  test("an active token of an active owner passes", () => {
    expect(checkGatewayToken(record(), NOW)).toEqual({ ok: true });
  });

  test("revoked wins over expired", () => {
    const result = checkGatewayToken(record({ revoked_utc: "2026-11-01 00:00:00", expires_utc: "2026-11-02 00:00:00" }), NOW);
    expect(result).toMatchObject({ ok: false, code: "TOKEN_REVOKED", status: 401 });
  });

  test("expired at exactly the expiry instant", () => {
    expect(checkGatewayToken(record({ expires_utc: "2026-11-08 14:05:09" }), NOW)).toMatchObject({ code: "TOKEN_EXPIRED", status: 401 });
    expect(checkGatewayToken(record({ expires_utc: "2026-11-08 14:05:10" }), NOW)).toEqual({ ok: true });
  });

  test("an archived owner, an archived org, a moved owner and a pending password change are refused", () => {
    expect(checkGatewayToken(record({ status: "archived" }), NOW)).toMatchObject({ code: "USER_ARCHIVED", status: 403 });
    expect(checkGatewayToken(record({ organization_status: "archived" }), NOW)).toMatchObject({ code: "ORG_ARCHIVED", status: 403 });
    expect(checkGatewayToken(record({ user_organization_id: 9 }), NOW)).toMatchObject({ code: "INVALID_TOKEN", status: 401 });
    expect(checkGatewayToken(record({ must_change_password: 1 }), NOW)).toMatchObject({ code: "PASSWORD_CHANGE_REQUIRED", status: 403 });
  });
});

describe("tokenState and shouldTouchToken", () => {
  test("states", () => {
    expect(tokenState({ revoked_utc: null, expires_utc: "2026-12-01 00:00:00" }, NOW)).toBe("active");
    expect(tokenState({ revoked_utc: null, expires_utc: "2026-11-01 00:00:00" }, NOW)).toBe("expired");
    expect(tokenState({ revoked_utc: "2026-11-01 00:00:00", expires_utc: "2026-11-02 00:00:00" }, NOW)).toBe("revoked");
  });

  test("last used is written at most once a minute", () => {
    expect(shouldTouchToken(null, NOW)).toBe(true);
    expect(shouldTouchToken("2026-11-08 14:04:30", NOW)).toBe(false);
    expect(shouldTouchToken("2026-11-08 14:04:09", NOW)).toBe(true);
  });
});

describe("scope intersection", () => {
  test("splits requested ids into granted and refused, de-duplicated", () => {
    expect(intersectScopes([1, 2, 2, 5], new Set([1, 2, 3]))).toEqual({ granted: [1, 2], refused: [5] });
    expect(intersectScopes([], new Set([1]))).toEqual({ granted: [], refused: [] });
  });

  test("ownerCanReach follows the role model", () => {
    const user = { role: "user", organizationId: 2 };
    const orgApi = { organization_id: 2, is_public: 0, is_enabled: 1 };
    expect(ownerCanReach(user, orgApi, false)).toBe(false);
    expect(ownerCanReach(user, orgApi, true)).toBe(true);
    expect(ownerCanReach(user, { ...orgApi, is_public: 1 }, false)).toBe(true);
    expect(ownerCanReach(user, { ...orgApi, organization_id: 3, is_public: 1 }, true)).toBe(false);
    expect(ownerCanReach(user, { ...orgApi, is_enabled: 0 }, true)).toBe(false);
    expect(ownerCanReach({ role: "org_admin", organizationId: 2 }, { ...orgApi, organization_id: 3, is_public: 1 }, false)).toBe(false);
    expect(ownerCanReach({ role: "global_admin", organizationId: 1 }, { ...orgApi, organization_id: 3 }, false)).toBe(true);
    expect(ownerCanReach({ role: "global_admin", organizationId: 1 }, { ...orgApi, is_enabled: 0 }, false)).toBe(false);
  });
});
