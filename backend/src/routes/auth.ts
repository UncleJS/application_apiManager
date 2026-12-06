import { Elysia, t } from "elysia";
import { db } from "../db/client";
import { sql } from "drizzle-orm";
import {
  hashPassword,
  MAX_PASSWORD_BYTES,
  MIN_PASSWORD_LENGTH,
  passwordTooLong,
  verifyAgainstDummy,
  verifyPassword
} from "../auth";
import { buildError } from "../utils/errors";
import { parseCookies } from "../utils/cookies";
import { config } from "../config";
import { loginClientIp, loginLimiter, normalizeLoginUsername } from "../utils/loginLimit";
import {
  buildSessionCookie,
  clearSessionCookie,
  createSession,
  getSessionUser,
  revokeOtherSessionsForUser,
  revokeSessionByToken,
  revokeSessionsForUser,
  SESSION_COOKIE
} from "../sessions";
import { authenticatePlugin } from "../middleware/authenticate";
import { logSecurityEvent } from "../logging";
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

      const recordFailure = async (userId: number | null, organizationId: number | null, reason: string) => {
        const locked = loginLimiter.recordFailure(clientIp, limitName);
        await logSecurityEvent({
          organizationId,
          userId,
          actionCode: "LOGIN_FAILURE",
          entityName: "auth",
          entityId: userId,
          metadata: { username: body.username.slice(0, USERNAME_MAX_LENGTH), clientIp, reason }
        });
        // One audit row per new lockout, not one per refused attempt.
        if (locked.length > 0) {
          await logSecurityEvent({
            organizationId,
            userId,
            actionCode: "LOGIN_RATE_LIMITED",
            entityName: "auth",
            entityId: userId,
            metadata: { username: body.username.slice(0, USERNAME_MAX_LENGTH), clientIp, scopes: locked }
          });
        }
        set.status = 401;
        return invalidCredentials();
      };

      // bcrypt only reads the first 72 bytes; refuse longer input instead of
      // letting two different passwords match.
      if (passwordTooLong(body.password)) {
        await verifyAgainstDummy("x");
        return recordFailure(null, null, "password_too_long");
      }

      const rows = await db.execute(
        sql`SELECT u.id, u.username, u.password_hash, u.organization_id, r.name as role, s.name as status, os.name as organization_status FROM users u JOIN roles r ON u.role_id = r.id JOIN user_statuses s ON u.status_id = s.id JOIN organizations o ON u.organization_id = o.id JOIN organization_statuses os ON o.status_id = os.id WHERE u.username = ${body.username}`
      );
      const data = rows[0] as unknown as LoginRow[];

      if (!data || data.length === 0) {
        await verifyAgainstDummy(body.password);
        return recordFailure(null, null, "unknown_user");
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
        return recordFailure(user.id, user.organization_id, "bad_password");
      }
      if (user.status !== "active") {
        return recordFailure(user.id, user.organization_id, "user_archived");
      }
      if (user.organization_status !== "active") {
        return recordFailure(user.id, user.organization_id, "org_archived");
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
        // Characters, not bytes: the 72-byte bcrypt limit is checked above.
        password: t.String({ minLength: 1, maxLength: MAX_PASSWORD_BYTES })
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
      }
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
      const limit = loginLimiter.check(clientIp, username);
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
        !passwordTooLong(body.currentPassword) && currentHash
          ? await verifyPassword(body.currentPassword, currentHash)
          : false;
      if (!valid) {
        loginLimiter.recordFailure(clientIp, username);
        set.status = 401;
        return buildError("INVALID_CREDENTIALS", "Current password is incorrect");
      }

      const newHash = await hashPassword(body.newPassword);
      await db.execute(
        sql`UPDATE users SET password_hash = ${newHash}, must_change_password = 0 WHERE id = ${authUser.id}`
      );
      // Every other session is signed out; the caller's own stays valid.
      if (authUser.sessionId) {
        await revokeOtherSessionsForUser(authUser.id, authUser.sessionId);
      } else {
        await revokeSessionsForUser(authUser.id);
      }
      loginLimiter.recordSuccess(clientIp, username);

      await logSecurityEvent({
        organizationId: authUser.organizationId,
        userId: authUser.id,
        actionCode: "PASSWORD_CHANGE",
        entityName: "user",
        entityId: authUser.id,
        metadata: { clientIp, wasRequired: Boolean(authUser.mustChangePassword) }
      });

      return { ok: true };
    },
    {
      body: t.Object({
        currentPassword: t.String({ minLength: 1, maxLength: MAX_PASSWORD_BYTES }),
        newPassword: t.String({ minLength: MIN_PASSWORD_LENGTH, maxLength: MAX_PASSWORD_BYTES })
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
