// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
/**
 * Gateway API tokens: scoped, revocable credentials for machine clients of the
 * gateway (gw host). They are a different kind of credential from the admin
 * session token and are never accepted where the other one is expected:
 *
 * - Format: `amgw_<12 hex>_<43 base64url>`. `amgw_<12 hex>` is the public,
 *   unique prefix (shown in the UI and used for the lookup); the rest is a
 *   256-bit secret. Session tokens are 43 base64url characters and never start
 *   with `amgw_` (generateSessionToken makes sure), so the kind is known from
 *   the string alone, before any database lookup.
 * - Storage: only SHA-256(token) is stored. The row is found by its prefix and
 *   the hash is compared in constant time.
 * - Effective access: the token's scopes (gateway_token_apis) AND everything the
 *   gateway checks for the owner at request time (user, org and API status,
 *   access windows, assignment). See authorize() in proxy.ts.
 */
import crypto from "node:crypto";
import { DateTime } from "luxon";
import { query, withTransaction, type Query } from "./db/index";
import { loggableError } from "./db/errors";
import { nowUtc, toUtcSql } from "./utils/datetime";
import { normalizeRole } from "./middleware/authenticate";
import { GATEWAY_TOKEN_SCHEME, isGatewayTokenFormat } from "./utils/tokenScheme";

export { GATEWAY_TOKEN_SCHEME, isGatewayTokenFormat };

const PREFIX_ID_HEX = 12;
const SECRET_CHARS = 43; // 32 random bytes, base64url without padding
const TOKEN_PATTERN = /^(amgw_[0-9a-f]{12})_([A-Za-z0-9_-]{43})$/;

/** last_used_UTC is written at most once per this many seconds per token. */
export const TOKEN_TOUCH_INTERVAL_SECONDS = 60;
/** Most active (unrevoked, unexpired) tokens one user may hold. */
export const MAX_ACTIVE_TOKENS_PER_USER = 50;
/** Most APIs in one token's scope. */
export const MAX_TOKEN_SCOPES = 100;

/** The public prefix of a well-formed gateway token, else null. */
export function gatewayTokenPrefix(token: string): string | null {
  const match = TOKEN_PATTERN.exec(token);
  return match ? match[1] : null;
}

/** SHA-256 of the whole token, as 64 hex characters. */
export function hashGatewayToken(token: string): string {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

/** Constant-time comparison of the token's hash with a stored hex hash. */
export function gatewayTokenHashMatches(token: string, storedHashHex: string): boolean {
  const computed = Buffer.from(hashGatewayToken(token), "hex");
  const stored = Buffer.from(String(storedHashHex ?? ""), "hex");
  if (stored.length !== computed.length) {
    // Still spend the same work as a real comparison.
    crypto.timingSafeEqual(computed, computed);
    return false;
  }
  return crypto.timingSafeEqual(computed, stored);
}

export type GeneratedGatewayToken = { token: string; prefix: string; hash: string };

/** A new random token with its prefix and hash. The token is shown once and never stored. */
export function generateGatewayToken(): GeneratedGatewayToken {
  const prefix = `${GATEWAY_TOKEN_SCHEME}${crypto.randomBytes(PREFIX_ID_HEX / 2).toString("hex")}`;
  const secret = crypto.randomBytes(32).toString("base64url");
  if (secret.length !== SECRET_CHARS) {
    throw new Error("unexpected token secret length");
  }
  const token = `${prefix}_${secret}`;
  return { token, prefix, hash: hashGatewayToken(token) };
}

// ── expiry ────────────────────────────────────────────────────────────────────

/**
 * Parses and checks a requested expiry (ISO 8601 with Z or an offset). It must
 * be in the future and at most `maxTtlDays` from now. Returns the UTC instant
 * or an error message.
 */
export function resolveTokenExpiry(
  value: string,
  maxTtlDays: number,
  now: DateTime = DateTime.utc()
): { ok: true; expires: DateTime } | { ok: false; message: string } {
  const parsed = DateTime.fromISO(String(value ?? ""), { setZone: true });
  if (!parsed.isValid || !/(Z|[+-]\d{2}:?\d{2})$/i.test(String(value).trim())) {
    return { ok: false, message: "expiresAt must be an ISO 8601 date-time with Z or an offset" };
  }
  const expires = parsed.toUTC().startOf("second");
  if (expires <= now) {
    return { ok: false, message: "expiresAt must be in the future" };
  }
  // A client clock a little fast (or "now + max" computed a moment ago) lands
  // just past the maximum: clamp anything within the slack to the maximum
  // instead of refusing it. Further out is a real error.
  const max = now.plus({ days: maxTtlDays }).startOf("second");
  if (expires > max) {
    if (expires > max.plus({ minutes: EXPIRY_CLAMP_MINUTES })) {
      return { ok: false, message: `expiresAt must be at most ${maxTtlDays} days from now` };
    }
    return { ok: true, expires: max };
  }
  return { ok: true, expires };
}

/** Slack past the maximum lifetime that is clamped rather than refused. */
export const EXPIRY_CLAMP_MINUTES = 10;

/**
 * Expiry from a lifetime in whole days, computed on the server clock (what the
 * UI sends, so a wrong browser clock cannot matter). 1 to `maxTtlDays`.
 */
export function resolveTokenTtl(
  ttlDays: number,
  maxTtlDays: number,
  now: DateTime = DateTime.utc()
): { ok: true; expires: DateTime } | { ok: false; message: string } {
  if (!Number.isInteger(ttlDays) || ttlDays < 1 || ttlDays > maxTtlDays) {
    return { ok: false, message: `ttlDays must be a whole number from 1 to ${maxTtlDays}` };
  }
  return { ok: true, expires: now.plus({ days: ttlDays }).startOf("second") };
}

// ── request-time checks ───────────────────────────────────────────────────────

/** A token row joined with its owner, as loaded for a gateway request. */
export type GatewayTokenRecord = {
  id: number;
  user_id: number;
  organization_id: number;
  token_hash: string;
  expires_utc: string;
  revoked_utc: string | null;
  last_used_utc: string | null;
  username: string;
  role: string;
  /** Owner's user status name. */
  status: string;
  /** Owner's current organization (a moved user's old tokens stop working). */
  user_organization_id: number;
  /** Status name of the owner's organization. */
  organization_status: string;
  must_change_password: number | boolean;
};

export type TokenDenyCode =
  | "INVALID_TOKEN"
  | "TOKEN_REVOKED"
  | "TOKEN_EXPIRED"
  | "USER_ARCHIVED"
  | "ORG_ARCHIVED"
  | "PASSWORD_CHANGE_REQUIRED";

export type TokenCheck = { ok: true } | { ok: false; code: TokenDenyCode; status: number; message: string };

function parseSqlUtc(value: string | Date | null | undefined): DateTime | null {
  if (!value) {
    return null;
  }
  const parsed = value instanceof Date ? DateTime.fromJSDate(value, { zone: "utc" }) : DateTime.fromSQL(value, { zone: "utc" });
  return parsed.isValid ? parsed : null;
}

/**
 * Whether a loaded token (whose hash already matched) may be used now. Order:
 * revoked, expired, then the owner: archived user, archived org, moved to
 * another org, password change pending.
 */
export function checkGatewayToken(record: GatewayTokenRecord, now: DateTime = DateTime.utc()): TokenCheck {
  if (record.revoked_utc) {
    return { ok: false, code: "TOKEN_REVOKED", status: 401, message: "Token revoked" };
  }
  const expires = parseSqlUtc(record.expires_utc);
  if (!expires || now >= expires) {
    return { ok: false, code: "TOKEN_EXPIRED", status: 401, message: "Token expired" };
  }
  if (record.status !== "active") {
    return { ok: false, code: "USER_ARCHIVED", status: 403, message: "User archived" };
  }
  if (record.organization_status !== "active") {
    return { ok: false, code: "ORG_ARCHIVED", status: 403, message: "Organization archived" };
  }
  if (Number(record.user_organization_id) !== Number(record.organization_id)) {
    return { ok: false, code: "INVALID_TOKEN", status: 401, message: "Invalid token" };
  }
  if (Number(record.must_change_password ?? 0)) {
    return { ok: false, code: "PASSWORD_CHANGE_REQUIRED", status: 403, message: "Password change required" };
  }
  return { ok: true };
}

/** Display state of a token for the lists: revoked wins over expired. */
export function tokenState(
  row: { revoked_utc?: string | Date | null; expires_utc: string | Date },
  now: DateTime = DateTime.utc()
): "active" | "expired" | "revoked" {
  if (row.revoked_utc) {
    return "revoked";
  }
  const expires = parseSqlUtc(row.expires_utc);
  return !expires || now >= expires ? "expired" : "active";
}

/** True when last_used_UTC is unset or older than the touch interval. */
export function shouldTouchToken(lastUsedUtc: string | Date | null, now: DateTime = DateTime.utc()): boolean {
  const last = parseSqlUtc(lastUsedUtc);
  if (!last) {
    return true;
  }
  return now.diff(last, "seconds").seconds >= TOKEN_TOUCH_INTERVAL_SECONDS;
}

/**
 * The scope ids a caller may put on a new token: the requested ids, de-duplicated,
 * that are all in `reachable`. Returns the ids missing from `reachable` as well,
 * so the route can refuse instead of silently dropping them.
 */
export function intersectScopes(
  requested: readonly number[],
  reachable: ReadonlySet<number>
): { granted: number[]; refused: number[] } {
  const unique = [...new Set(requested.map(Number))];
  return {
    granted: unique.filter((id) => reachable.has(id)),
    refused: unique.filter((id) => !reachable.has(id))
  };
}

/**
 * Whether an owner may put an API in a token's scope: global admins any
 * enabled API, everyone else an enabled API of their own organization that is
 * public or assigned to them (the APIs they see in the admin UI). Access
 * windows are not checked here; the gateway checks them, and everything else
 * again, on every request (authorize() in proxy.ts).
 */
export function ownerCanReach(
  owner: { role: string; organizationId: number },
  api: { organization_id: number | string; is_public: number | boolean | string; is_enabled: number | boolean | string },
  assigned: boolean
): boolean {
  if (!Number(api.is_enabled)) {
    return false;
  }
  if (normalizeRole(owner.role) === "global_admin") {
    return true;
  }
  if (Number(api.organization_id) !== Number(owner.organizationId)) {
    return false;
  }
  return Boolean(Number(api.is_public)) || assigned;
}

// ── database ──────────────────────────────────────────────────────────────────

export async function loadGatewayToken(prefix: string): Promise<GatewayTokenRecord | null> {
  const rows = await query<GatewayTokenRecord[]>(
    "SELECT t.id, t.user_id, t.organization_id, t.token_hash, t.expires_UTC AS expires_utc, t.revoked_UTC AS revoked_utc, t.last_used_UTC AS last_used_utc, u.username, u.organization_id AS user_organization_id, u.must_change_password, r.name AS role, us.name AS status, os.name AS organization_status FROM gateway_tokens t JOIN users u ON t.user_id = u.id JOIN roles r ON u.role_id = r.id JOIN user_statuses us ON u.status_id = us.id JOIN organizations o ON u.organization_id = o.id JOIN organization_statuses os ON o.status_id = os.id WHERE t.token_prefix = ?",
    [prefix]
  );
  const row = rows?.[0];
  return row ? { ...row, id: Number(row.id) } : null;
}

export async function tokenScopeIncludes(tokenId: number, apiId: number): Promise<boolean> {
  const rows = await query<{ id: number }[]>(
    "SELECT id FROM gateway_token_apis WHERE token_id = ? AND api_id = ?",
    [tokenId, apiId]
  );
  return Boolean(rows && rows.length > 0);
}

/**
 * Sets last_used_UTC, at most once per TOKEN_TOUCH_INTERVAL_SECONDS: the WHERE
 * clause keeps concurrent requests from writing it again within the interval.
 */
export async function touchGatewayToken(tokenId: number): Promise<void> {
  const now = DateTime.utc();
  await query(
    "UPDATE gateway_tokens SET last_used_UTC = ? WHERE id = ? AND (last_used_UTC IS NULL OR last_used_UTC <= ?)",
    [toUtcSql(now), tokenId, toUtcSql(now.minus({ seconds: TOKEN_TOUCH_INTERVAL_SECONDS }))]
  );
}

function affectedRows(result: unknown): number {
  return Number((result as { affectedRows?: number | string } | null)?.affectedRows ?? 0);
}

/**
 * Revoke every open token of a user (archive, move to another org, admin
 * password reset, or on request with a self-service password change).
 * Returns how many were revoked.
 */
export async function revokeGatewayTokensForUser(userId: number, byUserId: number | null = null, q: Query = query): Promise<number> {
  return affectedRows(await q(
    "UPDATE gateway_tokens SET revoked_UTC = ?, revoked_by_user_id = ? WHERE user_id = ? AND revoked_UTC IS NULL",
    [nowUtc(), byUserId, userId]
  ));
}

/** Revoke every open token of every user in an organization (org archive). Returns how many. */
export async function revokeGatewayTokensForOrg(organizationId: number, byUserId: number | null = null, q: Query = query): Promise<number> {
  return affectedRows(await q(
    "UPDATE gateway_tokens SET revoked_UTC = ?, revoked_by_user_id = ? WHERE organization_id = ? AND revoked_UTC IS NULL",
    [nowUtc(), byUserId, organizationId]
  ));
}

// ── purge of old tokens ───────────────────────────────────────────────────────

/** Most tokens deleted per transaction by purgeOldGatewayTokens. */
export const TOKEN_PURGE_BATCH_SIZE = 500;
/** Upper bound on batches per run, so one run can never loop forever. */
export const TOKEN_PURGE_MAX_BATCHES = 1000;

// "Dead long enough": revoked, or expired, before the cutoff. A live token, or
// one that ended inside the retention window, never matches.
const DEAD_BEFORE_CUTOFF = "((revoked_UTC IS NOT NULL AND revoked_UTC < ?) OR expires_UTC < ?)";

export type TokenPurgeDeps = {
  /** Plain statement outside any transaction (the candidate scan). */
  query: Query;
  /** Runs one batch in a transaction (withTransaction in production). */
  transaction: <T>(fn: (q: Query) => Promise<T>) => Promise<T>;
  now?: DateTime;
  batchSize?: number;
  maxBatches?: number;
  /** Checked before each batch: when it returns true the purge stops early (shutdown). */
  shouldStop?: () => boolean;
};

/**
 * Deletes gateway tokens revoked or expired more than `retentionDays` days ago,
 * with their scope rows. `retentionDays` 0 deletes nothing. Returns how many
 * tokens were deleted.
 *
 * Batched: each batch picks at most `batchSize` ids with a plain (non-locking)
 * read, then in one short transaction locks just those token rows by primary
 * key (re-checking the cutoff), deletes their scopes, then the tokens
 * (gateway_token_apis.token_id has a RESTRICT foreign key, not a cascade).
 * Locks are taken on tokens, then scopes, and never on `users`, so the purge
 * never waits on token create (users row first, then tokens).
 *
 * It can deadlock with a bulk revoke (revokeGatewayTokensForUser/-ForOrg):
 * those lock the user_id / organization_id index entry before the token row,
 * while deleting a locked token row then needs those same index entries. So
 * every bulk revoke runs inside withTransaction, which re-runs it once on a
 * deadlock; a purge batch that loses is likewise retried, or picked up by the
 * next run. access_logs.gateway_token_id has no foreign key: log rows stay.
 */
export async function purgeOldGatewayTokens(retentionDays: number, deps: TokenPurgeDeps): Promise<number> {
  if (!Number.isInteger(retentionDays) || retentionDays <= 0) {
    return 0;
  }
  const batchSize = deps.batchSize ?? TOKEN_PURGE_BATCH_SIZE;
  const maxBatches = deps.maxBatches ?? TOKEN_PURGE_MAX_BATCHES;
  const cutoff = toUtcSql((deps.now ?? DateTime.utc()).minus({ days: retentionDays }));
  let total = 0;
  for (let batch = 0; batch < maxBatches; batch += 1) {
    if (deps.shouldStop?.()) {
      break;
    }
    const candidates = await deps.query<{ id: number | string }[]>(
      `SELECT id FROM gateway_tokens WHERE ${DEAD_BEFORE_CUTOFF} ORDER BY id LIMIT ${Number(batchSize)}`,
      [cutoff, cutoff]
    );
    const ids = candidates.map((row) => Number(row.id));
    if (ids.length === 0) {
      break;
    }
    const deleted = await deps.transaction(async (q) => {
      const locked = await q<{ id: number | string }[]>(
        `SELECT id FROM gateway_tokens WHERE id IN (${placeholders(ids)}) AND ${DEAD_BEFORE_CUTOFF} FOR UPDATE`,
        [...ids, cutoff, cutoff]
      );
      const lockedIds = locked.map((row) => Number(row.id));
      if (lockedIds.length === 0) {
        return 0;
      }
      await q(`DELETE FROM gateway_token_apis WHERE token_id IN (${placeholders(lockedIds)})`, lockedIds);
      return affectedRows(await q(`DELETE FROM gateway_tokens WHERE id IN (${placeholders(lockedIds)})`, lockedIds));
    });
    total += deleted;
    // A short batch was the last one; a batch that deleted nothing would only
    // find the same rows again.
    if (ids.length < batchSize || deleted === 0) {
      break;
    }
  }
  return total;
}

function placeholders(values: unknown[]): string {
  return values.map(() => "?").join(", ");
}

export type TokenPurgeRunDeps = Partial<TokenPurgeDeps> & {
  log?: (message: string) => void;
  logError?: (...args: unknown[]) => void;
};

/**
 * Housekeeping entry point: runs the purge on the app database, logs the count
 * when anything was deleted, and logs (never throws) a failure. Returns the
 * count, or null when it failed.
 */
export async function runGatewayTokenPurge(retentionDays: number, deps: TokenPurgeRunDeps = {}): Promise<number | null> {
  const log = deps.log ?? console.log;
  const logError = deps.logError ?? console.error;
  try {
    const removed = await purgeOldGatewayTokens(retentionDays, {
      query: deps.query ?? query,
      transaction: deps.transaction ?? withTransaction,
      now: deps.now,
      batchSize: deps.batchSize,
      maxBatches: deps.maxBatches,
      shouldStop: deps.shouldStop
    });
    if (removed > 0) {
      log(`Purged ${removed} gateway API token(s) revoked or expired more than ${retentionDays} day(s) ago`);
    }
    return removed;
  } catch (error) {
    logError("gateway token purge failed:", loggableError(error));
    return null;
  }
}
