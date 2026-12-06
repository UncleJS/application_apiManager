import { clientIpFrom } from "./clientIp";

/**
 * In-memory login throttling with three independent scopes:
 *
 * - ip_user: one address guessing one account.
 * - ip:      one address across any usernames (random-username sprays).
 * - account: one username across any addresses (distributed guessing).
 *
 * Each scope counts failures in a sliding window. Reaching the limit locks the
 * key for a backoff period that doubles with every repeat lockout, up to a cap.
 * Each table holds at most `maxEntries` keys: stale keys are swept, and under
 * pressure unlocked keys are evicted before locked ones, so flooding the table
 * with junk usernames cannot release an active lock.
 */

export type LimitScope = "ip_user" | "ip" | "account";

export type LimitPolicy = {
  maxFailures: number;
  windowMs: number;
  baseLockMs: number;
  maxLockMs: number;
};

type Bucket = {
  failures: number;
  windowStart: number;
  lockedUntil: number;
  lockouts: number;
  lastSeen: number;
};

const MINUTE = 60 * 1000;
// How long a key's lockout count is remembered after its last failure.
const LOCKOUT_MEMORY_MS = 6 * 60 * MINUTE;

export const DEFAULT_LOGIN_POLICIES: Record<LimitScope, LimitPolicy> = {
  ip_user: { maxFailures: 10, windowMs: 15 * MINUTE, baseLockMs: 15 * MINUTE, maxLockMs: 120 * MINUTE },
  ip: { maxFailures: 50, windowMs: 15 * MINUTE, baseLockMs: 15 * MINUTE, maxLockMs: 120 * MINUTE },
  account: { maxFailures: 30, windowMs: 15 * MINUTE, baseLockMs: 5 * MINUTE, maxLockMs: 60 * MINUTE }
};

class LimitTable {
  private readonly buckets = new Map<string, Bucket>();

  constructor(private readonly policy: LimitPolicy, private readonly maxEntries: number) {}

  get size(): number {
    return this.buckets.size;
  }

  /** Milliseconds until the key may try again; 0 when it is not locked. */
  retryAfterMs(key: string, now: number): number {
    const bucket = this.buckets.get(key);
    if (!bucket || bucket.lockedUntil <= now) {
      return 0;
    }
    return bucket.lockedUntil - now;
  }

  /** Records a failure. Returns true when this failure locked the key. */
  fail(key: string, now: number): boolean {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      this.makeRoom(now);
      bucket = { failures: 0, windowStart: now, lockedUntil: 0, lockouts: 0, lastSeen: now };
      this.buckets.set(key, bucket);
    } else {
      // Re-insert so Map order stays least-recently-seen first.
      this.buckets.delete(key);
      this.buckets.set(key, bucket);
    }
    if (now - bucket.lastSeen > LOCKOUT_MEMORY_MS) {
      bucket.lockouts = 0;
    }
    if (now - bucket.windowStart > this.policy.windowMs) {
      bucket.failures = 0;
      bucket.windowStart = now;
    }
    bucket.lastSeen = now;
    bucket.failures += 1;
    if (bucket.failures < this.policy.maxFailures) {
      return false;
    }
    const lockMs = Math.min(this.policy.baseLockMs * 2 ** bucket.lockouts, this.policy.maxLockMs);
    bucket.lockouts += 1;
    bucket.lockedUntil = now + lockMs;
    bucket.failures = 0;
    bucket.windowStart = now;
    return true;
  }

  /** Forgets recent failures (after a successful login). Lockout history stays. */
  clearFailures(key: string): void {
    const bucket = this.buckets.get(key);
    if (bucket) {
      bucket.failures = 0;
    }
  }

  private isStale(bucket: Bucket, now: number): boolean {
    return bucket.lockedUntil <= now && now - bucket.lastSeen > Math.max(this.policy.windowMs, LOCKOUT_MEMORY_MS);
  }

  sweep(now: number): void {
    for (const [key, bucket] of this.buckets) {
      if (this.isStale(bucket, now)) {
        this.buckets.delete(key);
      }
    }
  }

  private makeRoom(now: number): void {
    if (this.buckets.size < this.maxEntries) {
      return;
    }
    // Free 10% at a time so a flood does not pay a full scan on every insert.
    const target = Math.floor(this.maxEntries * 0.9);
    this.sweep(now);
    if (this.buckets.size <= target) {
      return;
    }
    // Unlocked keys first, least recently seen first (Map order)...
    for (const [key, bucket] of this.buckets) {
      if (this.buckets.size <= target) {
        return;
      }
      if (bucket.lockedUntil <= now) {
        this.buckets.delete(key);
      }
    }
    // ...then, only if every key is locked, the oldest locked ones.
    for (const key of this.buckets.keys()) {
      if (this.buckets.size <= target) {
        return;
      }
      this.buckets.delete(key);
    }
  }

  clear(): void {
    this.buckets.clear();
  }
}

export type LoginCheck = { limited: false } | { limited: true; scope: LimitScope; retryAfterSeconds: number };

export function normalizeLoginUsername(username: string): string {
  return username.trim().toLowerCase();
}

export class LoginLimiter {
  private readonly tables: Record<LimitScope, LimitTable>;

  constructor(options: { policies?: Partial<Record<LimitScope, LimitPolicy>>; maxEntries?: number } = {}) {
    const policies = { ...DEFAULT_LOGIN_POLICIES, ...options.policies };
    const maxEntries = options.maxEntries ?? 10_000;
    this.tables = {
      ip_user: new LimitTable(policies.ip_user, maxEntries),
      ip: new LimitTable(policies.ip, maxEntries),
      account: new LimitTable(policies.account, maxEntries)
    };
  }

  private keys(ip: string, username: string): Record<LimitScope, string> {
    const user = normalizeLoginUsername(username);
    return { ip_user: `${ip}\n${user}`, ip, account: user };
  }

  /** Is this attempt blocked? Checked before any password work. */
  check(ip: string, username: string, now = Date.now()): LoginCheck {
    const keys = this.keys(ip, username);
    let worst: LoginCheck = { limited: false };
    for (const scope of ["ip_user", "ip", "account"] as const) {
      const waitMs = this.tables[scope].retryAfterMs(keys[scope], now);
      if (waitMs > 0) {
        const retryAfterSeconds = Math.ceil(waitMs / 1000);
        if (!worst.limited || retryAfterSeconds > worst.retryAfterSeconds) {
          worst = { limited: true, scope, retryAfterSeconds };
        }
      }
    }
    return worst;
  }

  /** Records a failed login. Returns the scopes this failure just locked. */
  recordFailure(ip: string, username: string, now = Date.now()): LimitScope[] {
    const keys = this.keys(ip, username);
    const locked: LimitScope[] = [];
    for (const scope of ["ip_user", "ip", "account"] as const) {
      if (this.tables[scope].fail(keys[scope], now)) {
        locked.push(scope);
      }
    }
    return locked;
  }

  /** A successful login clears the pair and account counters, never the IP's. */
  recordSuccess(ip: string, username: string): void {
    const keys = this.keys(ip, username);
    this.tables.ip_user.clearFailures(keys.ip_user);
    this.tables.account.clearFailures(keys.account);
  }

  sweep(now = Date.now()): void {
    for (const table of Object.values(this.tables)) {
      table.sweep(now);
    }
  }

  sizes(): Record<LimitScope, number> {
    return { ip_user: this.tables.ip_user.size, ip: this.tables.ip.size, account: this.tables.account.size };
  }

  reset(): void {
    for (const table of Object.values(this.tables)) {
      table.clear();
    }
  }
}

/** The process-wide limiter used by POST /auth/login. */
export const loginLimiter = new LoginLimiter();

/** Use the proxy-appended hop only when the peer is loopback. Ignore a client-supplied first hop. */
export function loginClientIp(peer: string | undefined, forwardedFor: string | undefined): string {
  return clientIpFrom(peer, forwardedFor);
}
