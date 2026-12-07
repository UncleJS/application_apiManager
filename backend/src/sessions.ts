// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import crypto from "node:crypto";
import { DateTime } from "luxon";
import { query, type Query } from "./db/index";
import { nowUtc, toUtcSql } from "./utils/datetime";
import { buildCookie } from "./utils/cookies";
import { truncateChars } from "./utils/text";
import { GATEWAY_TOKEN_SCHEME } from "./utils/tokenScheme";

// `__Host-` prefix: browsers accept it only with Secure, Path=/ and no Domain,
// so the cookie is pinned to the exact admin host that set it. Another host
// (for example the gateway host) can never set, shadow or receive it.
export const SESSION_COOKIE = "__Host-api_manager_session";

// Column sizes in `sessions` (0000_initial_schema.sql).
const USER_AGENT_MAX = 255;
const CLIENT_IP_MAX = 64;

// Revoked and expired rows are kept this long (for the sessions list), then purged.
export const SESSION_RETENTION_SECONDS = 24 * 60 * 60;

/** Set-Cookie value carrying a session token, for the admin host only. */
export function buildSessionCookie(token: string, maxAgeSeconds: number): string {
  return buildCookie(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: true,
    sameSite: "Strict",
    path: "/",
    maxAgeSeconds
  });
}

/** Set-Cookie value that clears the session cookie. */
export function clearSessionCookie(): string {
  return buildSessionCookie("", 0);
}

export type SessionUser = {
  session_id: number;
  user_id: number;
  username: string;
  organization_id: number;
  role: string;
  status: string;
  /** Status name of the user's organization; anything but "active" is refused. */
  organization_status?: string;
  must_change_password?: number | boolean;
  last_activity_utc: string;
  expires_at_utc: string;
  revoked_at_utc: string | null;
};

export function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

/** A new session token. It never starts with the gateway token scheme. */
export function generateSessionToken(): string {
  for (;;) {
    const token = crypto.randomBytes(32).toString("base64url");
    if (!token.startsWith(GATEWAY_TOKEN_SCHEME)) {
      return token;
    }
  }
}

export async function createSession(params: {
  userId: number;
  userAgent?: string;
  clientIp?: string;
  idleSeconds: number;
  hardMaxSeconds: number;
}): Promise<string> {
  const token = generateSessionToken();
  const tokenHash = hashToken(token);
  const now = DateTime.utc();
  const createdAt = nowUtc();
  const lastActivity = createdAt;
  const expiresAt = toUtcSql(now.plus({ seconds: params.hardMaxSeconds }));
  const userAgent = params.userAgent ? truncateChars(params.userAgent, USER_AGENT_MAX) : null;
  const clientIp = params.clientIp ? truncateChars(params.clientIp, CLIENT_IP_MAX) : null;

  await query(
    "INSERT INTO sessions (session_token_hash, user_id, created_UTC, last_activity_UTC, expires_UTC, user_agent, client_ip) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [tokenHash, params.userId, createdAt, lastActivity, expiresAt, userAgent, clientIp]
  );

  return token;
}

export async function getSessionUser(token: string): Promise<SessionUser | null> {
  const tokenHash = hashToken(token);
  const rows = await query<SessionUser[]>(
    "SELECT s.id as session_id, s.user_id, s.last_activity_UTC AS last_activity_utc, s.expires_UTC AS expires_at_utc, s.revoked_UTC AS revoked_at_utc, u.username, u.organization_id, u.must_change_password, r.name as role, us.name as status, os.name as organization_status FROM sessions s JOIN users u ON s.user_id = u.id JOIN roles r ON u.role_id = r.id JOIN user_statuses us ON u.status_id = us.id JOIN organizations o ON u.organization_id = o.id JOIN organization_statuses os ON o.status_id = os.id WHERE s.session_token_hash = ?",
    [tokenHash]
  );
  if (!rows || rows.length === 0) {
    return null;
  }
  return rows[0];
}

/** Why an existing, unexpired session may not be used, or null. */
export function sessionAccountBlock(session: SessionUser): { code: "USER_ARCHIVED" | "ORG_ARCHIVED"; message: string } | null {
  if (session.status !== "active") {
    return { code: "USER_ARCHIVED", message: "User is archived" };
  }
  if (session.organization_status !== undefined && session.organization_status !== "active") {
    return { code: "ORG_ARCHIVED", message: "Organization is archived" };
  }
  return null;
}

/**
 * True when last_activity_utc is older than `intervalSeconds`. Activity is
 * written at most once per interval per session, not on every request; the idle
 * timeout is therefore accurate to within that interval.
 */
export function shouldTouchSession(session: Pick<SessionUser, "last_activity_utc">, intervalSeconds: number, now = DateTime.utc()): boolean {
  if (intervalSeconds <= 0) {
    return true;
  }
  const last = DateTime.fromSQL(session.last_activity_utc, { zone: "utc" });
  if (!last.isValid) {
    return true;
  }
  return now.diff(last, "seconds").seconds >= intervalSeconds;
}

export async function touchSession(sessionId: number): Promise<void> {
  await query("UPDATE sessions SET last_activity_UTC = ? WHERE id = ?", [nowUtc(), sessionId]);
}

/** touchSession, throttled by `shouldTouchSession`. */
export async function touchSessionThrottled(session: SessionUser, intervalSeconds: number): Promise<void> {
  if (shouldTouchSession(session, intervalSeconds)) {
    await touchSession(session.session_id);
  }
}

export async function revokeSession(sessionId: number): Promise<void> {
  await query("UPDATE sessions SET revoked_UTC = ? WHERE id = ?", [nowUtc(), sessionId]);
}

export async function revokeSessionByToken(token: string): Promise<void> {
  const tokenHash = hashToken(token);
  await query("UPDATE sessions SET revoked_UTC = ? WHERE session_token_hash = ?", [nowUtc(), tokenHash]);
}

export async function revokeSessionsForUser(userId: number, q: Query = query): Promise<void> {
  await q(
    "UPDATE sessions SET revoked_UTC = ? WHERE user_id = ? AND revoked_UTC IS NULL",
    [nowUtc(), userId]
  );
}

/**
 * Inside a transaction: is this session of this user still unrevoked and
 * unexpired? Reads it with a shared lock, so it sees the latest committed
 * state (for example a password reset that revoked it while the request was
 * in flight) and a revoke cannot commit until this transaction ends.
 */
export async function sessionIsLive(q: Query, sessionId: number, userId: number): Promise<boolean> {
  const rows = await q<{ id: number | string }[]>(
    "SELECT id FROM sessions WHERE id = ? AND user_id = ? AND revoked_UTC IS NULL AND expires_UTC > ? LOCK IN SHARE MODE",
    [sessionId, userId, nowUtc()]
  );
  return rows.length > 0;
}

/** Revoke every open session of a user except one (the caller's own). */
export async function revokeOtherSessionsForUser(userId: number, keepSessionId: number, q: Query = query): Promise<void> {
  await q(
    "UPDATE sessions SET revoked_UTC = ? WHERE user_id = ? AND id <> ? AND revoked_UTC IS NULL",
    [nowUtc(), userId, keepSessionId]
  );
}

/** Revoke every open session of every user in an organization (on archive). */
export async function revokeSessionsForOrg(organizationId: number, q: Query = query): Promise<void> {
  await q(
    "UPDATE sessions s JOIN users u ON s.user_id = u.id SET s.revoked_UTC = ? WHERE u.organization_id = ? AND s.revoked_UTC IS NULL",
    [nowUtc(), organizationId]
  );
}

/**
 * Delete sessions revoked or hard-expired more than SESSION_RETENTION_SECONDS
 * ago. Returns the number of rows removed.
 */
export async function purgeSessions(now = DateTime.utc()): Promise<number> {
  const cutoff = toUtcSql(now.minus({ seconds: SESSION_RETENTION_SECONDS }));
  const result = await query<{ affectedRows?: number }>(
    "DELETE FROM sessions WHERE (revoked_UTC IS NOT NULL AND revoked_UTC < ?) OR expires_UTC < ?",
    [cutoff, cutoff]
  );
  return Number(result?.affectedRows ?? 0);
}

export function isSessionExpired(session: SessionUser, idleSeconds: number, _hardMaxSeconds: number): boolean {
  if (session.revoked_at_utc) {
    return true;
  }
  const now = DateTime.utc();
  const lastActivity = DateTime.fromSQL(session.last_activity_utc, { zone: "utc" });
  const expiresAt = DateTime.fromSQL(session.expires_at_utc, { zone: "utc" });
  if (now > expiresAt) {
    return true;
  }
  const idle = now.diff(lastActivity, "seconds").seconds;
  return idle > idleSeconds;
}
