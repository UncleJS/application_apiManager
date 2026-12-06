import { describe, expect, test } from "bun:test";
import { DEFAULT_LOGIN_POLICIES, LoginLimiter, loginClientIp } from "./loginLimit";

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

describe("login client address", () => {
  test("ignores a spoofed first forwarded hop", () => {
    expect(loginClientIp("127.0.0.1", "1.2.3.4, 203.0.113.9")).toBe("203.0.113.9");
    expect(loginClientIp("203.0.113.9", "1.2.3.4")).toBe("203.0.113.9");
    expect(loginClientIp("::ffff:127.0.0.1", "8.8.8.8, 198.51.100.4")).toBe("198.51.100.4");
    expect(loginClientIp(undefined, undefined)).toBe("unknown");
  });
});
