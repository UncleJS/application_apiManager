// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { Elysia, t } from "elysia";
import { db } from "../db/client";
import { sql } from "drizzle-orm";
import {
  hashPassword,
  MAX_PASSWORD_BYTES,
  MIN_PASSWORD_LENGTH,
  passwordTooLong,
  MAX_VERIFY_PASSWORD_LENGTH,
  needsRehash,
  verifyAgainstDummy,
  verifyPassword
} from "../auth";
import { buildError } from "../utils/errors";
import { parseCookies } from "../utils/cookies";
import { config } from "../config";
import { loginClientIp, loginLimiter, normalizeLoginUsername, type LimitScope } from "../utils/loginLimit";
import { nowUtc } from "../utils/datetime";
import {
  buildSessionCookie,
  clearSessionCookie,
  createSession,
  getSessionUser,
  revokeOtherSessionsForUser,
  revokeSessionByToken,
  revokeSessionsForUser,
  sessionIsLive,
  SESSION_COOKIE
} from "../sessions";
import { authenticatePlugin } from "../middleware/authenticate";
import { logSecurityEvent } from "../logging";
import { revokeGatewayTokensForUser } from "../gatewayTokens";
import { TransactionRefused, withTransaction } from "../db/index";
import { auditChanges } from "../utils/audit";
import { revokeSessionForAudit } from "./sessions";
import { dbErrorMessage } from "../db/errors";
import { OkResponse, MeResponse, ErrorResponse } from "../schemas/responses";

type LoginRow = {
  id: number;
  username: string;
  password_hash: string;
  organization_id: number;
  role: string;
  status: string;
  organization_status: string;
};

// Usernames are VARCHAR(120); 128 leaves room without inviting huge inputs.
export const USERNAME_MAX_LENGTH = 128;

// The caller already holds a session, so only its own address+account pair is
// limited: an account lock set by someone else must not block the change.
const PASSWORD_CHANGE_SCOPES: readonly LimitScope[] = ["ip_user"];

// Wrong current passwords allowed on one session before that session is
// revoked. Unlike the address limits, this follows a stolen session across
// addresses. Counts are in memory, like the login limits.
export const PASSWORD_CHANGE_MAX_FAILURES = 5;
const PASSWORD_CHANGE_TRACKED_MAX = 10_000;
const passwordChangeFailures = new Map<number, number>();

/** Counts a wrong current password; true when the session must be revoked. */
function recordPasswordChangeFailure(sessionId: number): boolean {
  const count = (passwordChangeFailures.get(sessionId) ?? 0) + 1;
  passwordChangeFailures.delete(sessionId);
  if (count >= PASSWORD_CHANGE_MAX_FAILURES) {
    return true;
  }
  if (passwordChangeFailures.size >= PASSWORD_CHANGE_TRACKED_MAX) {
    // Map order is oldest first.
    const oldest = passwordChangeFailures.keys().next().value;
    if (oldest !== undefined) {
      passwordChangeFailures.delete(oldest);
    }
  }
  passwordChangeFailures.set(sessionId, count);
  return false;
}

/** For tests. */
export function resetPasswordChangeFailures(): void {
  passwordChangeFailures.clear();
}

type HeaderValue = string | string[] | undefined;

function firstHeader(value: HeaderValue): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function bearerOrCookieToken(headers: Record<string, HeaderValue>): string | undefined {
  const authHeader = firstHeader(headers.authorization);
  if (authHeader && authHeader.startsWith("Bearer ")) {
    return authHeader.slice("Bearer ".length);
  }
  return parseCookies(firstHeader(headers.cookie))[SESSION_COOKIE];
}

function requestClientIp(
  headers: Record<string, HeaderValue>,
  server: { requestIP(request: Request): { address: string } | null } | null | undefined,
  request: Request
): string {
  const peer = server?.requestIP(request)?.address;
  return loginClientIp(peer, firstHeader(headers["x-forwarded-for"]));
}

const invalidCredentials = () => buildError("INVALID_CREDENTIALS", "Invalid username or password");

export const authPlugin = new Elysia({ prefix: "/auth" })
  .post(
    "/login",
    async ({ body, set, headers, server, request }) => {
      const clientIp = requestClientIp(headers, server, request);

      const limit = loginLimiter.check(clientIp, body.username);
      if (limit.limited) {
        set.status = 429;
        set.headers["retry-after"] = String(limit.retryAfterSeconds);
        return buildError("RATE_LIMITED", "Too many login attempts. Try again later.");
      }

      // Limiter key. Once the user row is found it becomes the stored
      // username, so case or accent variants that the collation matches to
      // the same account share one bucket.
      let limitName = body.username;

      // The typed username is stored only when it names a real account: an
      // unknown one is often a password typed into the wrong field.
      const recordFailure = async (
        account: { id: number; organization_id: number; username: string } | null,
        reason: string
      ) => {
        const userId = account?.id ?? null;
        const organizationId = account?.organization_id ?? null;
        const who = account ? { username: account.username } : { unknownUser: true };
        const locked = loginLimiter.recordFailure(clientIp, limitName);
        await logSecurityEvent({
          organizationId,
          userId,
          actionCode: "LOGIN_FAILURE",
          entityName: "auth",
          entityId: userId,
          metadata: { ...who, clientIp, reason }
        });
        // One audit row per new lockout. While locked, attempts are refused
        // with 429 above and write nothing.
        if (locked.length > 0) {
          await logSecurityEvent({
            organizationId,
            userId,
            actionCode: "LOGIN_RATE_LIMITED",
            entityName: "auth",
            entityId: userId,
            metadata: { ...who, clientIp, scopes: locked }
          });
        }
        set.status = 401;
        return invalidCredentials();
      };

      const rows = await db.execute(
        sql`SELECT u.id, u.username, u.password_hash, u.organization_id, r.name as role, s.name as status, os.name as organization_status FROM users u JOIN roles r ON u.role_id = r.id JOIN user_statuses s ON u.status_id = s.id JOIN organizations o ON u.organization_id = o.id JOIN organization_statuses os ON o.status_id = os.id WHERE u.username = ${body.username}`
      );
      const data = rows[0] as unknown as LoginRow[];

      if (!data || data.length === 0) {
        await verifyAgainstDummy(body.password);
        return recordFailure(null, "unknown_user");
      }

      const user = data[0];
      if (normalizeLoginUsername(user.username) !== normalizeLoginUsername(body.username)) {
        limitName = user.username;
        const canonicalLimit = loginLimiter.check(clientIp, limitName);
        if (canonicalLimit.limited) {
          set.status = 429;
          set.headers["retry-after"] = String(canonicalLimit.retryAfterSeconds);
          return buildError("RATE_LIMITED", "Too many login attempts. Try again later.");
        }
      }
      const valid = await verifyPassword(body.password, user.password_hash);
      if (!valid) {
        return recordFailure(user, "bad_password");
      }
      if (user.status !== "active") {
        return recordFailure(user, "user_archived");
      }
      if (user.organization_status !== "active") {
        return recordFailure(user, "org_archived");
      }

      // Move old bcryptjs ($2a$, lower cost) hashes to $2b$ cost 12. The new
      // hash covers the same 72 bytes the old one did.
      if (needsRehash(user.password_hash)) {
        try {
          const upgraded = await hashPassword(body.password);
          // Only if the hash is still the one just verified, so a password
          // changed meanwhile is never overwritten with the old one.
          await db.execute(
            sql`UPDATE users SET password_hash = ${upgraded}, updated_UTC = ${nowUtc()} WHERE id = ${user.id} AND password_hash = ${user.password_hash}`
          );
        } catch (error) {
          console.warn("password rehash failed:", dbErrorMessage(error));
        }
      }

      loginLimiter.recordSuccess(clientIp, limitName);

      const userAgent = firstHeader(headers["user-agent"]);
      const token = await createSession({
        userId: user.id,
        userAgent,
        clientIp,
        idleSeconds: config.sessionIdleSeconds,
        hardMaxSeconds: config.sessionHardMaxSeconds
      });

      await logSecurityEvent({
        organizationId: user.organization_id,
        userId: user.id,
        actionCode: "LOGIN_SUCCESS",
        entityName: "auth",
        entityId: user.id,
        metadata: { clientIp }
      });

      set.headers["Set-Cookie"] = buildSessionCookie(token, config.sessionHardMaxSeconds);

      return { ok: true };
    },
    {
      body: t.Object({
        username: t.String({ minLength: 1, maxLength: USERNAME_MAX_LENGTH }),
        // Longer than the 72-byte limit for new passwords: accounts created
        // before it may have longer ones, of which bcrypt reads 72 bytes.
        password: t.String({ minLength: 1, maxLength: MAX_VERIFY_PASSWORD_LENGTH })
      }),
      response: { 200: OkResponse, 401: ErrorResponse, 429: ErrorResponse }
    }
  )
  .use(authenticatePlugin)
  .get("/me", ({ authUser, _authError, _authStatus, set }) => {
    if (!authUser) {
      set.status = _authStatus && _authStatus >= 400 ? _authStatus : 401;
      return _authError!;
    }
    return {
      user: {
        id: authUser.id,
        role: authUser.role,
        organizationId: authUser.organizationId,
        username: authUser.username,
        mustChangePassword: Boolean(authUser.mustChangePassword)
      },
      // IANA zone access windows are evaluated in (ACCESS_WINDOW_TZ), so the UI
      // can label window times with it.
      accessWindowTimeZone: config.accessWindowTimeZone
    };
  }, { response: { 200: MeResponse, 401: ErrorResponse, 403: ErrorResponse } })
  .post(
    "/password",
    async ({ authUser, _authError, _authStatus, body, set, headers, server, request }) => {
      if (!authUser) {
        set.status = _authStatus && _authStatus >= 400 ? _authStatus : 401;
        return _authError!;
      }
      const clientIp = requestClientIp(headers, server, request);
      const username = authUser.username ?? String(authUser.id);

      // A stolen session must not be able to guess the current password freely.
      const limit = loginLimiter.check(clientIp, username, Date.now(), PASSWORD_CHANGE_SCOPES);
      if (limit.limited) {
        set.status = 429;
        set.headers["retry-after"] = String(limit.retryAfterSeconds);
        return buildError("RATE_LIMITED", "Too many attempts. Try again later.");
      }

      const tooLong = passwordTooLong(body.newPassword);
      if (tooLong) {
        set.status = 400;
        return buildError("PASSWORD_TOO_LONG", tooLong);
      }
      if (body.newPassword === body.currentPassword) {
        set.status = 400;
        return buildError("PASSWORD_UNCHANGED", "The new password must differ from the current one");
      }

      const rows = await db.execute(sql`SELECT password_hash FROM users WHERE id = ${authUser.id}`);
      const data = rows[0] as unknown as { password_hash: string }[];
      const currentHash = data?.[0]?.password_hash;
      const valid =
        currentHash
          ? await verifyPassword(body.currentPassword, currentHash)
          : false;
      if (!valid) {
        loginLimiter.recordFailure(clientIp, username, Date.now(), PASSWORD_CHANGE_SCOPES);
        set.status = 401;
        if (authUser.sessionId && recordPasswordChangeFailure(authUser.sessionId)) {
          const revokeChanges = await revokeSessionForAudit(authUser.sessionId);
          set.headers["Set-Cookie"] = clearSessionCookie();
          await logSecurityEvent({
            organizationId: authUser.organizationId,
            userId: authUser.id,
            actionCode: "SESSION_REVOKE",
            entityName: "session",
            entityId: authUser.sessionId,
            metadata: { clientIp, reason: "password_change_failures", failures: PASSWORD_CHANGE_MAX_FAILURES },
            changes: revokeChanges
          });
          return buildError("SESSION_REVOKED", "Too many wrong current passwords. Sign in again.");
        }
        return buildError("INVALID_CREDENTIALS", "Current password is incorrect");
      }
      if (authUser.sessionId) {
        passwordChangeFailures.delete(authUser.sessionId);
      }

      const newHash = await hashPassword(body.newPassword);
      // The new password, the session sign-out and the optional token revoke
      // commit together (or not at all) under the users row lock that token
      // creation also takes, so a create in flight cannot slip a live token
      // in after the revoke sweep.
      let gatewayTokensRevoked: number;
      let wasForced: boolean;
      try {
        ({ gatewayTokensRevoked, wasForced } = await withTransaction(async (q) => {
          // Re-check under the lock what was checked before it. An admin reset
          // that committed while this request was hashing has changed the hash
          // (the current password we verified is no longer the password) and
          // revoked this session; writing now would undo that reset. The users
          // row is locked first, as in lockUserRow, and also gives the audit's
          // "before" must_change_password.
          const lockedRows = await q<{ password_hash: string; must_change_password: number | string }[]>(
            "SELECT password_hash, must_change_password FROM users WHERE id = ? FOR UPDATE",
            [authUser.id]
          );
          const locked = lockedRows[0];
          if (!locked || locked.password_hash !== currentHash) {
            throw new TransactionRefused(401, "INVALID_CREDENTIALS", "The password was changed meanwhile. Sign in again.");
          }
          if (authUser.sessionId && !(await sessionIsLive(q, authUser.sessionId, authUser.id))) {
            throw new TransactionRefused(401, "SESSION_EXPIRED", "Session expired");
          }
          await q(
            "UPDATE users SET password_hash = ?, must_change_password = 0, updated_UTC = ? WHERE id = ?",
            [newHash, nowUtc(), authUser.id]
          );
          // Every other session is signed out; the caller's own stays valid.
          if (authUser.sessionId) {
            await revokeOtherSessionsForUser(authUser.id, authUser.sessionId, q);
          } else {
            await revokeSessionsForUser(authUser.id, q);
          }
          // Opt-in: someone who suspects their account was used can end their
          // gateway API tokens in the same step. Off by default, so a routine
          // change does not break their clients.
          const revoked = body.revokeApiTokens === true ? await revokeGatewayTokensForUser(authUser.id, authUser.id, q) : 0;
          return { gatewayTokensRevoked: revoked, wasForced: Number(locked.must_change_password) === 1 };
        }));
      } catch (error) {
        if (error instanceof TransactionRefused) {
          set.status = error.status;
          return buildError(error.code, error.message);
        }
        throw error;
      }
      loginLimiter.recordSuccess(clientIp, username);

      await logSecurityEvent({
        organizationId: authUser.organizationId,
        userId: authUser.id,
        actionCode: "PASSWORD_CHANGE",
        entityName: "user",
        entityId: authUser.id,
        metadata: {
          clientIp,
          wasRequired: Boolean(authUser.mustChangePassword),
          revokeApiTokens: body.revokeApiTokens === true,
          gatewayTokensRevoked
        },
        // Hashes, redacted by auditChanges: records only that it changed.
        // "forcedChange", not "mustChangePassword": keys containing
        // "password" are redacted.
        changes: auditChanges(
          { password: currentHash, forcedChange: wasForced },
          { password: newHash, forcedChange: false }
        )
      });
      if (gatewayTokensRevoked > 0) {
        await logSecurityEvent({
          organizationId: authUser.organizationId,
          userId: authUser.id,
          actionCode: "GATEWAY_TOKEN_REVOKE",
          entityName: "user",
          entityId: authUser.id,
          metadata: { ownerUserId: authUser.id, count: gatewayTokensRevoked, reason: "password_change" }
        });
      }

      return { ok: true };
    },
    {
      body: t.Object({
        currentPassword: t.String({ minLength: 1, maxLength: MAX_VERIFY_PASSWORD_LENGTH }),
        newPassword: t.String({ minLength: MIN_PASSWORD_LENGTH, maxLength: MAX_PASSWORD_BYTES }),
        // Also revoke all of the caller's gateway API tokens. Default false.
        revokeApiTokens: t.Optional(t.Boolean())
      }),
      response: { 200: OkResponse, 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 429: ErrorResponse }
    }
  )
  .post("/logout", async ({ headers, set }) => {
    const token = bearerOrCookieToken(headers);
    if (token) {
      const session = await getSessionUser(token);
      await revokeSessionByToken(token);
      if (session && !session.revoked_at_utc) {
        await logSecurityEvent({
          organizationId: session.organization_id,
          userId: session.user_id,
          actionCode: "LOGOUT",
          entityName: "session",
          entityId: Number(session.session_id)
        });
      }
    }

    set.status = 200;
    set.headers["Set-Cookie"] = clearSessionCookie();

    return { ok: true };
  }, { response: { 200: OkResponse } });
