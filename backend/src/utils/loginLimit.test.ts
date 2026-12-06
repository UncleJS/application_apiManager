// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { describe, expect, test } from "bun:test";
import { DEFAULT_LOGIN_POLICIES, LoginLimiter, loginClientIp, MAX_TRUSTED_PER_USER } from "./loginLimit";
import { ipLimitKey } from "./clientIp";

const MINUTE = 60_000;
const T0 = 1_000_000;

function randomName(index: number): string {
  return `user-${index}-${Math.random().toString(36).slice(2, 10)}`;
}

describe("login limiter: ip + username", () => {
  test("locks the pair after 10 failures, with Retry-After", () => {
    const limiter = new LoginLimiter();
    for (let attempt = 0; attempt < 9; attempt += 1) {
      limiter.recordFailure("203.0.113.5", "Ada", T0);
    }
    expect(limiter.check("203.0.113.5", "Ada", T0).limited).toBe(false);
    expect(limiter.recordFailure("203.0.113.5", "Ada", T0)).toEqual(["ip_user"]);
    const check = limiter.check("203.0.113.5", "ada", T0);
    expect(check).toEqual({ limited: true, scope: "ip_user", retryAfterSeconds: 15 * 60 });
    // Another address can still try the same account.
    expect(limiter.check("198.51.100.7", "Ada", T0).limited).toBe(false);
  });

  test("backoff doubles on each repeat lockout, up to the cap", () => {
    const limiter = new LoginLimiter();
    let now = T0;
    const lockMinutes: number[] = [];
    for (let round = 0; round < 5; round += 1) {
      for (let attempt = 0; attempt < 10; attempt += 1) {
        limiter.recordFailure("203.0.113.5", "Ada", now);
      }
      const check = limiter.check("203.0.113.5", "Ada", now);
      if (!check.limited) throw new Error("expected a lock");
      lockMinutes.push(check.retryAfterSeconds / 60);
      now += check.retryAfterSeconds * 1000 + 1;
    }
    expect(lockMinutes).toEqual([15, 30, 60, 120, 120]);
  });

  test("a success clears the pair and account counters", () => {
    const limiter = new LoginLimiter();
    for (let attempt = 0; attempt < 9; attempt += 1) {
      limiter.recordFailure("203.0.113.5", "Ada", T0);
    }
    limiter.recordSuccess("203.0.113.5", "Ada");
    limiter.recordFailure("203.0.113.5", "Ada", T0);
    expect(limiter.check("203.0.113.5", "Ada", T0).limited).toBe(false);
  });
});

describe("login limiter: per IP across usernames", () => {
  test("random usernames from one address hit the IP limit", () => {
    const limiter = new LoginLimiter();
    const max = DEFAULT_LOGIN_POLICIES.ip.maxFailures;
    for (let index = 0; index < max - 1; index += 1) {
      limiter.recordFailure("203.0.113.5", randomName(index), T0);
    }
    expect(limiter.check("203.0.113.5", randomName(999), T0).limited).toBe(false);
    expect(limiter.recordFailure("203.0.113.5", randomName(1000), T0)).toContain("ip");
    const check = limiter.check("203.0.113.5", randomName(1001), T0);
    expect(check.limited && check.scope).toBe("ip");
    // A different address is unaffected.
    expect(limiter.check("198.51.100.7", randomName(1002), T0).limited).toBe(false);
  });

  test("a success does not reset the IP counter", () => {
    const limiter = new LoginLimiter();
    const max = DEFAULT_LOGIN_POLICIES.ip.maxFailures;
    for (let index = 0; index < max - 1; index += 1) {
      limiter.recordFailure("203.0.113.5", randomName(index), T0);
    }
    limiter.recordSuccess("203.0.113.5", "real-user");
    limiter.recordFailure("203.0.113.5", randomName(5000), T0);
    expect(limiter.check("203.0.113.5", "real-user", T0).limited).toBe(true);
  });
});

describe("login limiter: per account across addresses", () => {
  test("many addresses guessing one account lock that account", () => {
    const limiter = new LoginLimiter();
    const max = DEFAULT_LOGIN_POLICIES.account.maxFailures;
    for (let index = 0; index < max; index += 1) {
      limiter.recordFailure(`198.51.100.${index}`, "Ada", T0);
    }
    const check = limiter.check("192.0.2.200", "ADA ", T0);
    expect(check.limited && check.scope).toBe("account");
    expect(check.limited && check.retryAfterSeconds).toBe(5 * 60);
    // The lock ends after its backoff.
    expect(limiter.check("192.0.2.200", "Ada", T0 + 5 * MINUTE + 1).limited).toBe(false);
  });

  test("failures outside the window do not add up", () => {
    const limiter = new LoginLimiter();
    const max = DEFAULT_LOGIN_POLICIES.account.maxFailures;
    for (let index = 0; index < max - 1; index += 1) {
      limiter.recordFailure(`198.51.100.${index}`, "Ada", T0);
    }
    limiter.recordFailure("198.51.100.250", "Ada", T0 + 16 * MINUTE);
    expect(limiter.check("192.0.2.1", "Ada", T0 + 16 * MINUTE).limited).toBe(false);
  });
});

describe("login limiter: memory cap", () => {
  test("each table stays at or below maxEntries under a random-username flood", () => {
    const limiter = new LoginLimiter({ maxEntries: 100 });
    for (let index = 0; index < 1000; index += 1) {
      limiter.recordFailure(`10.0.${index % 250}.${index % 7}`, randomName(index), T0 + index);
    }
    const sizes = limiter.sizes();
    expect(sizes.ip_user).toBeLessThanOrEqual(100);
    expect(sizes.account).toBeLessThanOrEqual(100);
    expect(sizes.ip).toBeLessThanOrEqual(100);
  });

  test("eviction drops unlocked keys before an active lock", () => {
    const limiter = new LoginLimiter({ maxEntries: 50 });
    for (let attempt = 0; attempt < 10; attempt += 1) {
      limiter.recordFailure("203.0.113.5", "victim", T0);
    }
    expect(limiter.check("203.0.113.5", "victim", T0).limited).toBe(true);
    for (let index = 0; index < 500; index += 1) {
      limiter.recordFailure(`198.18.${index % 200}.1`, randomName(index), T0 + 1);
    }
    const check = limiter.check("203.0.113.5", "victim", T0 + 2);
    expect(check.limited && check.scope).toBe("ip_user");
  });

  test("sweep removes stale unlocked keys", () => {
    const limiter = new LoginLimiter();
    limiter.recordFailure("203.0.113.5", "Ada", T0);
    limiter.sweep(T0 + 7 * 60 * MINUTE);
    expect(limiter.sizes()).toEqual({ ip_user: 0, ip: 0, account: 0 });
  });
});

describe("login limiter: trusted pairs", () => {
  function lockAccountFromElsewhere(limiter: LoginLimiter, username: string, now: number) {
    for (let index = 0; index < DEFAULT_LOGIN_POLICIES.account.maxFailures; index += 1) {
      limiter.recordFailure(`198.51.100.${index}`, username, now);
    }
  }

  test("an attacker locks the account, but its owner's known-good address still gets in", () => {
    const limiter = new LoginLimiter();
    limiter.recordSuccess("203.0.113.5", "Ada", T0);
    lockAccountFromElsewhere(limiter, "Ada", T0 + MINUTE);

    const stranger = limiter.check("192.0.2.200", "Ada", T0 + MINUTE);
    expect(stranger.limited && stranger.scope).toBe("account");
    expect(limiter.check("203.0.113.5", "ADA", T0 + MINUTE).limited).toBe(false);
  });

  test("a trusted pair still has its own ip_user limit", () => {
    const limiter = new LoginLimiter();
    limiter.recordSuccess("203.0.113.5", "Ada", T0);
    for (let index = 0; index < DEFAULT_LOGIN_POLICIES.ip_user.maxFailures; index += 1) {
      limiter.recordFailure("203.0.113.5", "Ada", T0);
    }
    const check = limiter.check("203.0.113.5", "Ada", T0);
    expect(check.limited && check.scope).toBe("ip_user");
  });

  test("a trusted pair's typos do not count against the account", () => {
    const limiter = new LoginLimiter();
    limiter.recordSuccess("203.0.113.5", "Ada", T0);
    for (let index = 0; index < 40; index += 1) {
      // Spread over windows so the pair itself never locks.
      limiter.recordFailure("203.0.113.5", "Ada", T0 + index * 16 * MINUTE);
    }
    expect(limiter.check("192.0.2.200", "Ada", T0 + 40 * 16 * MINUTE).limited).toBe(false);
  });

  test("trust expires after 30 days", () => {
    const limiter = new LoginLimiter();
    limiter.recordSuccess("203.0.113.5", "Ada", T0);
    const later = T0 + 31 * 24 * 60 * MINUTE;
    lockAccountFromElsewhere(limiter, "Ada", later);
    expect(limiter.check("203.0.113.5", "Ada", later).limited).toBe(true);
  });

  test("the ip_user scope alone ignores an account lock", () => {
    const limiter = new LoginLimiter();
    lockAccountFromElsewhere(limiter, "Ada", T0);
    expect(limiter.check("203.0.113.5", "Ada", T0).limited).toBe(true);
    expect(limiter.check("203.0.113.5", "Ada", T0, ["ip_user"]).limited).toBe(false);
    // and failures recorded under ip_user alone leave the account untouched
    const fresh = new LoginLimiter();
    for (let index = 0; index < 40; index += 1) {
      fresh.recordFailure(`198.51.100.${index}`, "Bob", T0, ["ip_user"]);
    }
    expect(fresh.check("192.0.2.1", "Bob", T0).limited).toBe(false);
  });

  test("the trusted set is capped", () => {
    const limiter = new LoginLimiter({ maxEntries: 5 });
    for (let index = 0; index < 20; index += 1) {
      limiter.recordSuccess(`198.51.100.${index}`, "Ada", T0);
    }
    expect(limiter.trustedSize).toBe(5);
    expect(limiter.isTrusted("198.51.100.19", "Ada", T0)).toBe(true);
    expect(limiter.isTrusted("198.51.100.0", "Ada", T0)).toBe(false);
  });

  test("one account logging in from many addresses keeps only its newest few", () => {
    const limiter = new LoginLimiter({ maxEntries: 100 });
    limiter.recordSuccess("203.0.113.5", "victim", T0);
    for (let index = 0; index < 500; index += 1) {
      limiter.recordSuccess(`2001:db8:${index.toString(16)}::1`, "insider", T0 + 1);
    }
    expect(limiter.trustedSize).toBe(MAX_TRUSTED_PER_USER + 1);
    expect(limiter.isTrusted("203.0.113.5", "victim", T0 + 2)).toBe(true);
    expect(limiter.isTrusted("2001:db8:1f3::1", "insider", T0 + 2)).toBe(true);
    expect(limiter.isTrusted("2001:db8:0::1", "insider", T0 + 2)).toBe(false);
  });

  test("logging in again from a trusted address does not use up the per-user allowance", () => {
    const limiter = new LoginLimiter();
    for (let round = 0; round < 3; round += 1) {
      for (let index = 0; index < MAX_TRUSTED_PER_USER; index += 1) {
        limiter.recordSuccess(`198.51.100.${index}`, "Ada", T0 + round);
      }
    }
    expect(limiter.trustedSize).toBe(MAX_TRUSTED_PER_USER);
    expect(limiter.isTrusted("198.51.100.0", "Ada", T0 + 5)).toBe(true);
  });
});

describe("login limiter: IPv6 grouping", () => {
  test("ipLimitKey groups IPv6 by /64 and leaves IPv4 alone", () => {
    expect(ipLimitKey("203.0.113.5")).toBe("203.0.113.5");
    expect(ipLimitKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe("2001:0db8:0001:0002::/64");
    expect(ipLimitKey("2001:db8:1:2::1")).toBe("2001:0db8:0001:0002::/64");
    expect(ipLimitKey("[2001:DB8:1:2::99]")).toBe("2001:0db8:0001:0002::/64");
    expect(ipLimitKey("fe80::1%eth0")).toBe("fe80:0000:0000:0000::/64");
    expect(ipLimitKey("::1")).toBe("0000:0000:0000:0000::/64");
    expect(ipLimitKey("::ffff:198.51.100.7")).toBe("198.51.100.7");
    expect(ipLimitKey("unknown")).toBe("unknown");
    expect(ipLimitKey("1:2:3")).toBe("1:2:3");
  });

  test("rotating addresses inside one /64 shares the ip limit", () => {
    const limiter = new LoginLimiter();
    for (let index = 0; index < DEFAULT_LOGIN_POLICIES.ip.maxFailures; index += 1) {
      limiter.recordFailure(`2001:db8:1:2::${index.toString(16)}`, randomName(index), T0);
    }
    const check = limiter.check("2001:db8:1:2:ffff::1", randomName(999), T0);
    expect(check.limited && check.scope).toBe("ip");
    expect(limiter.check("2001:db8:1:3::1", randomName(1000), T0).limited).toBe(false);
  });
});

describe("login client address", () => {
  test("ignores a spoofed first forwarded hop", () => {
    expect(loginClientIp("127.0.0.1", "1.2.3.4, 203.0.113.9")).toBe("203.0.113.9");
    expect(loginClientIp("203.0.113.9", "1.2.3.4")).toBe("203.0.113.9");
    expect(loginClientIp("::ffff:127.0.0.1", "8.8.8.8, 198.51.100.4")).toBe("198.51.100.4");
    expect(loginClientIp(undefined, undefined)).toBe("unknown");
  });
});
