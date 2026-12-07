// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { Elysia } from "elysia";
import { buildError, type ErrorPayload } from "../utils/errors";
import { parseCookies } from "../utils/cookies";
import { config } from "../config";
import {
  clearSessionCookie,
  getSessionUser,
  isSessionExpired,
  revokeSession,
  SESSION_COOKIE,
  sessionAccountBlock,
  touchSessionThrottled
} from "../sessions";
import { isGatewayTokenFormat } from "../utils/tokenScheme";

export type AuthUser = {
  id: number;
  role: string;
  organizationId: number;
  username?: string;
  /** The session row behind this request (absent in tests that inject a user). */
  sessionId?: number;
  /** True until the user sets a new password through POST /auth/password. */
  mustChangePassword?: boolean;
};

export function normalizeRole(role: string | null | undefined): string {
  if (!role) {
    return "";
  }
  return role.trim().toLowerCase().replace(/[\s-]+/g, "_");
}

type AuthResult = {
  authUser: AuthUser | null;
  _authError: ErrorPayload | null;
  /** HTTP status to use when a route refuses the request for lack of auth. */
  _authStatus: number;
};

function fail(status: number, code: string, message: string): AuthResult {
  return { authUser: null, _authError: buildError(code, message), _authStatus: status };
}

/**
 * Resolves the caller from a Bearer token or the session cookie. It never sets
 * the response status itself: public routes that use it (logout, me) decide
 * their own status, and the protected-route guard in app.ts applies
 * `_authStatus` when it refuses a request.
 */
export const authenticatePlugin = new Elysia({ name: "authenticate" }).derive(
  { as: "global" },
  async ({ headers, set }): Promise<AuthResult> => {
    const authHeader = headers.authorization;
    const cookieToken = parseCookies(headers.cookie)[SESSION_COOKIE];
    const token =
      authHeader && authHeader.startsWith("Bearer ")
        ? authHeader.slice("Bearer ".length)
        : cookieToken;
    const source =
      authHeader && authHeader.startsWith("Bearer ")
        ? "header"
        : cookieToken
          ? "cookie"
          : undefined;

    if (!token) {
      return fail(401, "AUTH_REQUIRED", "Authorization required");
    }

    // A gateway API token is never an admin credential. It is refused by its
    // format alone, before any lookup, from the header or a cookie.
    if (isGatewayTokenFormat(token.trim())) {
      return fail(401, "INVALID_TOKEN", "Invalid token");
    }

    const session = await getSessionUser(token);
    if (!session) {
      return fail(401, "INVALID_TOKEN", "Invalid token");
    }

    if (isSessionExpired(session, config.sessionIdleSeconds, config.sessionHardMaxSeconds)) {
      if (!session.revoked_at_utc) {
        await revokeSession(session.session_id);
      }
      if (source === "cookie") {
        set.headers["Set-Cookie"] = clearSessionCookie();
      }
      return fail(401, "SESSION_EXPIRED", "Session expired");
    }

    const block = sessionAccountBlock(session);
    if (block) {
      return fail(403, block.code, block.message);
    }

    await touchSessionThrottled(session, config.sessionTouchIntervalSeconds);
    return {
      authUser: {
        id: session.user_id,
        role: normalizeRole(session.role),
        organizationId: session.organization_id,
        username: session.username,
        sessionId: Number(session.session_id),
        mustChangePassword: Boolean(Number(session.must_change_password ?? 0))
      },
      _authError: null,
      _authStatus: 200
    };
  }
);
