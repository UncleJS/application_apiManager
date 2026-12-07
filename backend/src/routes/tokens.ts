// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
/**
 * Gateway API tokens on the admin API. Every signed-in user manages their own
 * tokens (create, list, revoke). Admins list and revoke the tokens of the users
 * they manage, under the same rules as sessions (authz.ts): a global admin all
 * of them, an org admin those of plain users in their org and their own.
 *
 * The token itself appears in exactly one response: the one that creates it.
 * Lists, audit rows and logs carry the id and the public prefix only.
 */
import { Elysia, t } from "elysia";
import { checkUserManagement, type TargetUser } from "../authz";
import { config } from "../config";
import { lockUserRow, query as dbQuery, TransactionRefused, withTransaction, type QueryValue } from "../db/index";
import {
  generateGatewayToken,
  intersectScopes,
  MAX_ACTIVE_TOKENS_PER_USER,
  MAX_TOKEN_SCOPES,
  ownerCanReach,
  resolveTokenExpiry,
  resolveTokenTtl,
  tokenState
} from "../gatewayTokens";
import { logSecurityEvent } from "../logging";
import { sessionIsLive } from "../sessions";
import { requireRole } from "../middleware/requireRole";
import { MyTokenList, TokenCreated, TokenList, TokenScopeList, OkResponse, ErrorResponse, authErrors } from "../schemas/responses";
import type { ProtectedContext } from "../types/http";
import type { AuthUser } from "../middleware/authenticate";
import { auditChanges } from "../utils/audit";
import { nowUtc, serializeUtcFields, toUtcIso, toUtcSql } from "../utils/datetime";
import { buildError } from "../utils/errors";
import { resolveListLimit } from "../utils/listLimit";

export const TOKEN_NAME_MAX = 100;

type TokenRow = {
  id: number | string;
  name: string;
  token_prefix: string;
  user_id: number | string;
  username: string;
  organization_id: number | string;
  organization_name: string;
  created_at_utc: string;
  expires_at_utc: string;
  last_used_at_utc: string | null;
  revoked_at_utc: string | null;
};

type ScopeRow = { token_id: number | string; id: number | string; name: string; base_path: string };

type CandidateApiRow = {
  id: number | string;
  name: string;
  base_path: string;
  organization_id: number | string;
  organization_name: string;
  is_public: number | string;
  is_enabled: number | string;
  assigned: number | string;
};

type CreateTokenBody = { name: string; apiIds: number[]; ttlDays?: number; expiresAt?: string };
type TokenParams = { id: string };
type TokensQuery = { userId?: string; orgId?: string; limit?: string };

// Never select token_hash here: list rows go straight into responses.
const TOKEN_COLUMNS =
  "t.id, t.name, t.token_prefix, t.user_id, u.username, t.organization_id, o.name AS organization_name, t.created_UTC AS created_at_utc, t.expires_UTC AS expires_at_utc, t.last_used_UTC AS last_used_at_utc, t.revoked_UTC AS revoked_at_utc";
const TOKEN_FROM =
  "FROM gateway_tokens t JOIN users u ON t.user_id = u.id JOIN organizations o ON t.organization_id = o.id JOIN roles r ON u.role_id = r.id";

/** Token rows with their scopes, as list items (UTC fields as ISO 8601 Z). */
async function withScopes(rows: TokenRow[]) {
  const ids = rows.map((row) => Number(row.id));
  const scopes = ids.length
    ? await dbQuery<ScopeRow[]>(
        `SELECT ta.token_id, a.id, a.name, a.base_path FROM gateway_token_apis ta JOIN api_definitions a ON ta.api_id = a.id WHERE ta.token_id IN (${ids.map(() => "?").join(", ")}) ORDER BY a.name ASC`,
        ids
      )
    : [];
  const byToken = new Map<number, { id: number; name: string; base_path: string }[]>();
  for (const scope of scopes) {
    const list = byToken.get(Number(scope.token_id)) ?? [];
    list.push({ id: Number(scope.id), name: scope.name, base_path: scope.base_path });
    byToken.set(Number(scope.token_id), list);
  }
  return rows.map((row) => ({
    ...serializeUtcFields(row),
    id: Number(row.id),
    user_id: Number(row.user_id),
    organization_id: Number(row.organization_id),
    state: tokenState({ revoked_utc: row.revoked_at_utc, expires_utc: row.expires_at_utc }),
    apis: byToken.get(Number(row.id)) ?? []
  }));
}

/** The APIs `user` may put in a token's scope right now (see ownerCanReach). */
async function reachableApis(user: AuthUser) {
  const global = user.role === "global_admin";
  const rows = await dbQuery<CandidateApiRow[]>(
    `SELECT a.id, a.name, a.base_path, a.organization_id, o.name AS organization_name, a.is_public, a.is_enabled, (p.id IS NOT NULL) AS assigned FROM api_definitions a JOIN organizations o ON a.organization_id = o.id LEFT JOIN user_api_permissions p ON p.api_id = a.id AND p.user_id = ? WHERE a.is_enabled = 1${global ? "" : " AND a.organization_id = ?"} ORDER BY a.name ASC`,
    global ? [user.id] : [user.id, user.organizationId]
  );
  return rows
    .filter((row) => ownerCanReach(user, row, Boolean(Number(row.assigned))))
    .map((row) => ({
      id: Number(row.id),
      name: row.name,
      base_path: row.base_path,
      organization_id: Number(row.organization_id),
      organization_name: row.organization_name
    }));
}

/** Why a token could not be created inside the locked transaction. */
export class TokenCreateRefused extends TransactionRefused {}

/** The id of the 'active' row of a status lookup table (read outside any transaction). */
async function activeStatusId(table: "user_statuses" | "organization_statuses"): Promise<number | undefined> {
  const rows = await dbQuery<{ id: number | string }[]>(`SELECT id FROM ${table} WHERE name = 'active'`);
  return rows[0] === undefined ? undefined : Number(rows[0].id);
}

/**
 * Creates the token and its scopes in one transaction that first locks the
 * owner's users row (FOR UPDATE), and only that row. Archiving the user, moving them,
 * a password reset and a self-service revoke all lock it too, and concurrent
 * creates by the same user take the same lock, so:
 * - the active-token count and the insert cannot interleave with another
 *   create (the 50-token limit holds under concurrency);
 * - the owner is re-checked as active, in an active org and still in the
 *   caller's org; an archive that commits first is seen here, one that comes
 *   later waits for this commit and its token revocation then includes ours;
 * - the caller's session is re-checked as live, so a reset that revoked it
 *   while this request was in flight refuses the create.
 * The org row is read with a shared lock for the same reason (org archive).
 */
async function insertToken(
  user: AuthUser,
  name: string,
  apiIds: number[],
  expiresUtc: string
): Promise<{ id: number; token: string; prefix: string }> {
  const generated = generateGatewayToken();
  // Lookup ids, read before the transaction: inside it, a plain read before
  // the locking reads would fix the snapshot early (see lockUserRow).
  const activeUserStatus = await activeStatusId("user_statuses");
  const activeOrgStatus = await activeStatusId("organization_statuses");
  return withTransaction(async (q) => {
    // Locking reads first, plain reads (the count) after them.
    // Lock the users row only. Joining user_statuses here would also lock
    // its shared 'active' row and serialise every create (and user create or
    // unarchive) across all users.
    const owner = await lockUserRow(q, user.id);
    if (!owner || Number(owner.status_id) !== activeUserStatus) {
      throw new TokenCreateRefused(403, "USER_ARCHIVED", "User is archived");
    }
    if (Number(owner.organization_id) !== Number(user.organizationId)) {
      // The session is revoked when the user moves org; treat it as gone.
      throw new TokenCreateRefused(401, "INVALID_TOKEN", "Invalid token");
    }
    // The caller's session must still be live now that we hold the lock: a
    // password reset (or a self-service change that revokes tokens) takes the
    // same lock and revokes sessions and tokens in one transaction. If it
    // committed while this request was in flight, refuse.
    if (user.sessionId === undefined || !(await sessionIsLive(q, user.sessionId, user.id))) {
      throw new TokenCreateRefused(401, "SESSION_EXPIRED", "Session expired");
    }
    // The org row alone, with a shared lock: an org archive that commits
    // first is seen here, one that comes later waits for this commit.
    const org = await q<{ status_id: number | string }[]>(
      "SELECT status_id FROM organizations WHERE id = ? LOCK IN SHARE MODE",
      [user.organizationId]
    );
    if (!org[0] || Number(org[0].status_id) !== activeOrgStatus) {
      throw new TokenCreateRefused(403, "ORG_ARCHIVED", "Organization is archived");
    }
    const countRows = await q<{ n: number | string }[]>(
      "SELECT COUNT(*) AS n FROM gateway_tokens WHERE user_id = ? AND revoked_UTC IS NULL AND expires_UTC > ?",
      [user.id, nowUtc()]
    );
    if (Number(countRows[0]?.n ?? 0) >= MAX_ACTIVE_TOKENS_PER_USER) {
      throw new TokenCreateRefused(409, "TOKEN_LIMIT", `At most ${MAX_ACTIVE_TOKENS_PER_USER} active tokens per user. Revoke one first.`);
    }
    const result = await q<{ insertId: number | string }>(
      "INSERT INTO gateway_tokens (user_id, organization_id, name, token_prefix, token_hash, created_UTC, expires_UTC) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [user.id, user.organizationId, name, generated.prefix, generated.hash, nowUtc(), expiresUtc]
    );
    const id = Number(result.insertId);
    await q(
      `INSERT INTO gateway_token_apis (token_id, api_id) VALUES ${apiIds.map(() => "(?, ?)").join(", ")}`,
      apiIds.flatMap((apiId) => [id, apiId])
    );
    return { id, token: generated.token, prefix: generated.prefix };
  });
}

type RevokeFields = { revokedUtc: string | null; revokedByUserId: number | null };

/**
 * Revokes one token in a transaction that locks only its gateway_tokens row
 * (FOR UPDATE, the first statement), so the audit's before value is the row
 * this update changes. Returns null when it is gone (purged) or already
 * revoked: nothing to change, nothing to audit. The UPDATE also takes a
 * shared lock on the revoker's users row (revoked_by_user_id is a foreign
 * key), so it can deadlock with a bulk revoke (archive, move, password reset:
 * users row, then token rows) of the revoker's own tokens. The loser is
 * rolled back and withTransaction re-runs it once; the audit is written after
 * commit, so the retry adds no row.
 */
function revokeToken(tokenId: number, revokedByUserId: number): Promise<{ before: RevokeFields; after: RevokeFields } | null> {
  return withTransaction(async (q) => {
    const rows = await q<{ revoked_UTC: string | null; revoked_by_user_id: number | string | null }[]>(
      "SELECT revoked_UTC, revoked_by_user_id FROM gateway_tokens WHERE id = ? FOR UPDATE",
      [tokenId]
    );
    const row = rows[0];
    if (!row || row.revoked_UTC !== null) return null;
    const now = nowUtc();
    await q("UPDATE gateway_tokens SET revoked_UTC = ?, revoked_by_user_id = ? WHERE id = ? AND revoked_UTC IS NULL", [
      now,
      revokedByUserId,
      tokenId
    ]);
    return {
      before: { revokedUtc: null, revokedByUserId: row.revoked_by_user_id === null ? null : Number(row.revoked_by_user_id) },
      after: { revokedUtc: toUtcIso(now), revokedByUserId }
    };
  });
}

export const tokensPlugin = new Elysia({ prefix: "/tokens" })
  // ── own tokens (every role) ────────────────────────────────────────────────
  .get("/mine", async (context) => {
    const { authUser, _authError, set } = context as unknown as ProtectedContext;
    if (!authUser) { set.status = 401; return _authError; }
    const rows = await dbQuery<TokenRow[]>(
      `SELECT ${TOKEN_COLUMNS} ${TOKEN_FROM} WHERE t.user_id = ? ORDER BY t.created_UTC DESC, t.id DESC LIMIT ?`,
      [authUser.id, resolveListLimit(undefined)]
    );
    return { items: await withScopes(rows), max_ttl_days: config.gatewayTokenMaxTtlDays };
  }, { response: { 200: MyTokenList, ...authErrors } })
  .get("/scopes", async (context) => {
    const { authUser, _authError, set } = context as unknown as ProtectedContext;
    if (!authUser) { set.status = 401; return _authError; }
    return { items: await reachableApis(authUser) };
  }, { response: { 200: TokenScopeList, ...authErrors } })
  .post(
    "/",
    async (context) => {
      const { body, authUser, _authError, set } = context as unknown as ProtectedContext<Record<string, unknown>, CreateTokenBody>;
      if (!authUser) { set.status = 401; return _authError; }
      const name = body.name.trim();
      if (!name) { set.status = 400; return buildError("INVALID_REQUEST", "Name is required"); }
      // ttlDays (what the UI sends) is turned into an instant on the server
      // clock. expiresAt is kept for API clients; one of the two is required.
      if ((body.ttlDays === undefined) === (body.expiresAt === undefined)) {
        set.status = 400;
        return buildError("INVALID_REQUEST", "Send either ttlDays or expiresAt");
      }
      const expiry = body.ttlDays !== undefined
        ? resolveTokenTtl(body.ttlDays, config.gatewayTokenMaxTtlDays)
        : resolveTokenExpiry(body.expiresAt ?? "", config.gatewayTokenMaxTtlDays);
      if (!expiry.ok) { set.status = 400; return buildError("INVALID_REQUEST", expiry.message); }

      const reachable = new Set((await reachableApis(authUser)).map((api) => api.id));
      const { granted, refused } = intersectScopes(body.apiIds, reachable);
      if (refused.length > 0) {
        set.status = 403;
        return buildError("FORBIDDEN", "A token can only include APIs you can reach", { apiIds: refused });
      }
      if (granted.length === 0) { set.status = 400; return buildError("INVALID_REQUEST", "Choose at least one API"); }

      const expiresUtc = toUtcSql(expiry.expires);
      let created: Awaited<ReturnType<typeof insertToken>>;
      try {
        created = await insertToken(authUser, name, granted, expiresUtc);
      } catch (error) {
        if (error instanceof TokenCreateRefused) {
          set.status = error.status;
          return buildError(error.code, error.message);
        }
        throw error;
      }
      await logSecurityEvent({
        organizationId: authUser.organizationId,
        userId: authUser.id,
        actionCode: "GATEWAY_TOKEN_CREATE",
        entityName: "gateway_token",
        entityId: created.id,
        metadata: { tokenId: created.id, tokenPrefix: created.prefix, name, apiIds: granted, expiresUtc: expiry.expires.toISO() },
        // Never the token or its hash: the prefix identifies it.
        changes: auditChanges(null, {
          name,
          tokenPrefix: created.prefix,
          expiresUtc: toUtcIso(expiresUtc),
          apiIds: [...granted].sort((a, b) => a - b)
        })
      });
      set.status = 201;
      return { id: created.id, token: created.token, token_prefix: created.prefix, expires_at_utc: expiry.expires.toISO() ?? "" };
    },
    {
      body: t.Object({
        name: t.String({ minLength: 1, maxLength: TOKEN_NAME_MAX }),
        apiIds: t.Array(t.Integer({ minimum: 1 }), { minItems: 1, maxItems: MAX_TOKEN_SCOPES }),
        ttlDays: t.Optional(t.Integer({ minimum: 1, maximum: 3650 })),
        expiresAt: t.Optional(t.String({ minLength: 1, maxLength: 40 }))
      }),
      response: { 201: TokenCreated, 400: ErrorResponse, 409: ErrorResponse, ...authErrors }
    }
  )
  .post("/:id/revoke", async (context) => {
    const { params, authUser, _authError, set } = context as unknown as ProtectedContext<Record<string, unknown>, unknown, TokenParams>;
    if (!authUser) { set.status = 401; return _authError; }
    const tokenId = Number.parseInt(params.id, 10);
    if (Number.isNaN(tokenId)) { set.status = 400; return buildError("INVALID_REQUEST", "Invalid token id"); }

    const rows = await dbQuery<(TargetUser & { token_prefix: string; revoked_at_utc: string | null })[]>(
      "SELECT u.id, u.organization_id, r.name AS role, t.token_prefix, t.revoked_UTC AS revoked_at_utc FROM gateway_tokens t JOIN users u ON t.user_id = u.id JOIN roles r ON u.role_id = r.id WHERE t.id = ?",
      [tokenId]
    );
    const owner = rows?.[0];
    const isOwner = owner && Number(owner.id) === Number(authUser.id);
    // Users who are not admins only ever see their own tokens.
    if (!owner || (!isOwner && authUser.role !== "global_admin" && authUser.role !== "org_admin")) {
      set.status = 404;
      return buildError("NOT_FOUND", "Token not found");
    }
    if (!isOwner) {
      const manageError = checkUserManagement(authUser, owner);
      if (manageError) { set.status = manageError.status; return manageError.error; }
    }
    if (owner.revoked_at_utc) {
      return { ok: true };
    }

    const revoked = await revokeToken(tokenId, authUser.id);
    // Revoked (or purged) meanwhile: nothing changed, nothing to audit.
    if (!revoked) return { ok: true };
    await logSecurityEvent({
      organizationId: Number(owner.organization_id),
      userId: authUser.id,
      actionCode: "GATEWAY_TOKEN_REVOKE",
      entityName: "gateway_token",
      entityId: tokenId,
      metadata: { tokenId, tokenPrefix: owner.token_prefix, tokenUserId: Number(owner.id) },
      changes: auditChanges(revoked.before, revoked.after)
    });
    return { ok: true };
  }, { response: { 200: OkResponse, 400: ErrorResponse, 404: ErrorResponse, ...authErrors } })
  // ── admin list ─────────────────────────────────────────────────────────────
  .get("/", async (context) => {
    const { query, authUser, _authError, set } = context as unknown as ProtectedContext<TokensQuery>;
    if (!authUser) { set.status = 401; return _authError; }
    const roleError = requireRole(["global_admin", "org_admin"])(authUser);
    if (roleError) { set.status = roleError.status; return roleError.error; }
    const userId = query?.userId ? Number.parseInt(query.userId, 10) : null;
    const orgId = query?.orgId ? Number.parseInt(query.orgId, 10) : null;
    if (query?.userId && Number.isNaN(userId)) { set.status = 400; return buildError("INVALID_REQUEST", "Invalid userId"); }
    if (query?.orgId && Number.isNaN(orgId)) { set.status = 400; return buildError("INVALID_REQUEST", "Invalid orgId"); }

    const conditions: string[] = ["1=1"];
    const params: QueryValue[] = [];
    if (authUser.role !== "global_admin") {
      // Tokens issued in the admin's org (t.organization_id, not the owner's
      // current org: a user who moved keeps their old org's token and API
      // names out of the new org admin's view), owned by plain users or by
      // the admin.
      conditions.push("t.organization_id = ?", "(r.name = 'user' OR t.user_id = ?)");
      params.push(authUser.organizationId, authUser.id);
    } else if (orgId) {
      conditions.push("t.organization_id = ?");
      params.push(orgId);
    }
    if (userId) {
      conditions.push("t.user_id = ?");
      params.push(userId);
    }
    const rows = await dbQuery<TokenRow[]>(
      `SELECT ${TOKEN_COLUMNS} ${TOKEN_FROM} WHERE ${conditions.join(" AND ")} ORDER BY t.created_UTC DESC, t.id DESC LIMIT ?`,
      [...params, resolveListLimit(query?.limit)]
    );
    return { items: await withScopes(rows) };
  }, { response: { 200: TokenList, 400: ErrorResponse, ...authErrors } });
