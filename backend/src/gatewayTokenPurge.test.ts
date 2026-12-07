// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { describe, expect, test } from "bun:test";
import { DateTime } from "luxon";
import { purgeOldGatewayTokens, runGatewayTokenPurge, TOKEN_PURGE_BATCH_SIZE, type TokenPurgeDeps } from "./gatewayTokens";
import type { Query, QueryValue } from "./db/index";

const NOW = DateTime.fromISO("2026-11-08T14:05:09Z", { zone: "utc" });
const sqlTime = (dt: DateTime) => dt.toUTC().toFormat("yyyy-LL-dd HH:mm:ss");
const daysAgo = (days: number) => sqlTime(NOW.minus({ days }));
const daysAhead = (days: number) => sqlTime(NOW.plus({ days }));

type Token = { id: number; expires_UTC: string; revoked_UTC: string | null };
type Scope = { token_id: number; api_id: number };

/**
 * In-memory stand-in for gateway_tokens and gateway_token_apis. It answers the
 * purge's statements (and only those) and records every statement, so the
 * tests can check both the outcome and what was sent to the database.
 */
function fakeDb(tokens: Token[], scopes: Scope[]) {
  const state = { tokens: [...tokens], scopes: [...scopes], statements: [] as { sql: string; params: QueryValue[]; tx: boolean }[], transactions: 0 };

  const dead = (t: Token, cutoff: string) =>
    (t.revoked_UTC !== null && t.revoked_UTC < cutoff) || t.expires_UTC < cutoff;

  const run = (tx: boolean): Query => (async (sqlText: string, params: QueryValue[] = []) => {
    const s = sqlText.replace(/\s+/g, " ").trim();
    state.statements.push({ sql: s, params, tx });
    let m: RegExpExecArray | null;
    if ((m = /^SELECT id FROM gateway_tokens WHERE \(\(revoked_UTC IS NOT NULL AND revoked_UTC < \?\) OR expires_UTC < \?\) ORDER BY id LIMIT (\d+)$/.exec(s))) {
      const [cutoff] = params as string[];
      return state.tokens.filter((t) => dead(t, cutoff)).sort((a, b) => a.id - b.id).slice(0, Number(m[1])).map((t) => ({ id: t.id }));
    }
    if (/^SELECT id FROM gateway_tokens WHERE id IN \([?, ]+\) AND \(\(revoked_UTC IS NOT NULL AND revoked_UTC < \?\) OR expires_UTC < \?\) FOR UPDATE$/.test(s)) {
      const cutoff = params[params.length - 1] as string;
      const ids = params.slice(0, -2).map(Number);
      return state.tokens.filter((t) => ids.includes(t.id) && dead(t, cutoff)).map((t) => ({ id: t.id }));
    }
    if (/^DELETE FROM gateway_token_apis WHERE token_id IN \([?, ]+\)$/.test(s)) {
      const ids = params.map(Number);
      const before = state.scopes.length;
      state.scopes = state.scopes.filter((x) => !ids.includes(x.token_id));
      return { affectedRows: before - state.scopes.length };
    }
    if (/^DELETE FROM gateway_tokens WHERE id IN \([?, ]+\)$/.test(s)) {
      const ids = params.map(Number);
      if (state.scopes.some((x) => ids.includes(x.token_id))) {
        throw new Error("Cannot delete or update a parent row: a foreign key constraint fails (fk_gateway_token_api_token)");
      }
      const before = state.tokens.length;
      state.tokens = state.tokens.filter((t) => !ids.includes(t.id));
      return { affectedRows: before - state.tokens.length };
    }
    throw new Error(`unexpected SQL in purge test: ${s}`);
  }) as Query;

  const deps: TokenPurgeDeps = {
    query: run(false),
    transaction: async (fn) => {
      state.transactions += 1;
      return fn(run(true));
    },
    now: NOW
  };
  return { state, deps };
}

describe("purgeOldGatewayTokens", () => {
  const tokens: Token[] = [
    { id: 1, expires_UTC: daysAhead(30), revoked_UTC: daysAgo(200) }, // revoked long ago → purged
    { id: 2, expires_UTC: daysAgo(200), revoked_UTC: null }, // expired long ago → purged
    { id: 3, expires_UTC: daysAhead(30), revoked_UTC: daysAgo(10) }, // revoked inside the window → kept
    { id: 4, expires_UTC: daysAhead(30), revoked_UTC: null }, // live → kept
    { id: 5, expires_UTC: daysAgo(10), revoked_UTC: null }, // expired inside the window → kept
    { id: 6, expires_UTC: daysAgo(179), revoked_UTC: daysAgo(181) } // revoked 181 days ago → purged
  ];
  const scopes: Scope[] = [
    { token_id: 1, api_id: 10 },
    { token_id: 1, api_id: 11 },
    { token_id: 2, api_id: 10 },
    { token_id: 3, api_id: 10 },
    { token_id: 4, api_id: 11 }
  ];

  test("deletes only tokens revoked or expired before the cutoff, with their scopes", async () => {
    const { state, deps } = fakeDb(tokens, scopes);
    expect(await purgeOldGatewayTokens(180, deps)).toBe(3);
    expect(state.tokens.map((t) => t.id)).toEqual([3, 4, 5]);
    expect(state.scopes).toEqual([{ token_id: 3, api_id: 10 }, { token_id: 4, api_id: 11 }]);
  });

  test("the cutoff is now minus the retention, in UTC SQL format", async () => {
    const { state, deps } = fakeDb(tokens, scopes);
    await purgeOldGatewayTokens(180, deps);
    expect(state.statements[0].params).toEqual([daysAgo(180), daysAgo(180)]);
    expect(state.statements[0].params[0]).toBe("2026-05-12 14:05:09");
  });

  test("scopes are deleted before tokens, inside the transaction, after locking the token rows", async () => {
    const { state, deps } = fakeDb(tokens, scopes);
    await purgeOldGatewayTokens(180, deps);
    const inTx = state.statements.filter((s) => s.tx).map((s) => s.sql.split(" WHERE ")[0]);
    expect(inTx).toEqual(["SELECT id FROM gateway_tokens", "DELETE FROM gateway_token_apis", "DELETE FROM gateway_tokens"]);
    expect(state.statements.find((s) => s.tx)!.sql.endsWith("FOR UPDATE")).toBe(true);
    // The candidate scan is a plain read outside the transaction.
    expect(state.statements[0].tx).toBe(false);
    expect(state.statements[0].sql).not.toContain("FOR UPDATE");
  });

  test("never touches users or access_logs", async () => {
    const { state, deps } = fakeDb(tokens, scopes);
    await purgeOldGatewayTokens(180, deps);
    for (const { sql } of state.statements) {
      expect(sql).not.toMatch(/\busers\b|access_logs/);
    }
  });

  test("retention 0 disables the purge: no statement at all", async () => {
    const { state, deps } = fakeDb(tokens, scopes);
    expect(await purgeOldGatewayTokens(0, deps)).toBe(0);
    expect(state.statements).toEqual([]);
    expect(state.tokens).toHaveLength(tokens.length);
  });

  test("nothing old enough: one scan, no transaction", async () => {
    const { state, deps } = fakeDb(tokens.filter((t) => [3, 4, 5].includes(t.id)), scopes);
    expect(await purgeOldGatewayTokens(180, deps)).toBe(0);
    expect(state.statements).toHaveLength(1);
    expect(state.transactions).toBe(0);
  });

  test("a large backlog is deleted in batches of at most batchSize", async () => {
    const backlog: Token[] = Array.from({ length: 1203 }, (_, i) => ({ id: i + 1, expires_UTC: daysAgo(400), revoked_UTC: null }));
    backlog.push({ id: 5000, expires_UTC: daysAhead(5), revoked_UTC: null });
    const backlogScopes: Scope[] = backlog.map((t) => ({ token_id: t.id, api_id: 1 }));
    const { state, deps } = fakeDb(backlog, backlogScopes);
    expect(await purgeOldGatewayTokens(180, deps)).toBe(1203);
    expect(state.transactions).toBe(3); // 500 + 500 + 203
    for (const s of state.statements.filter((x) => x.sql.startsWith("DELETE FROM gateway_tokens "))) {
      expect(s.params.length).toBeLessThanOrEqual(TOKEN_PURGE_BATCH_SIZE);
    }
    expect(state.tokens.map((t) => t.id)).toEqual([5000]);
    expect(state.scopes).toEqual([{ token_id: 5000, api_id: 1 }]);
  });

  test("an exact multiple of the batch size ends with an empty scan", async () => {
    const backlog: Token[] = Array.from({ length: 4 }, (_, i) => ({ id: i + 1, expires_UTC: daysAgo(400), revoked_UTC: null }));
    const { state, deps } = fakeDb(backlog, []);
    expect(await purgeOldGatewayTokens(180, { ...deps, batchSize: 2 })).toBe(4);
    expect(state.transactions).toBe(2);
    expect(state.statements.filter((s) => !s.tx)).toHaveLength(3);
  });

  test("stops when a batch deletes nothing, instead of looping on the same rows", async () => {
    const { state, deps } = fakeDb(tokens, scopes);
    let scans = 0;
    const stuck: TokenPurgeDeps = {
      ...deps,
      batchSize: 1,
      // The scan keeps returning a candidate that the locked re-check rejects.
      query: (async () => {
        scans += 1;
        return [{ id: 4 }];
      }) as Query
    };
    expect(await purgeOldGatewayTokens(180, stuck)).toBe(0);
    expect(scans).toBe(1);
    expect(state.tokens).toHaveLength(tokens.length);
  });

  test("maxBatches bounds one run", async () => {
    const backlog: Token[] = Array.from({ length: 10 }, (_, i) => ({ id: i + 1, expires_UTC: daysAgo(400), revoked_UTC: null }));
    const { state, deps } = fakeDb(backlog, []);
    expect(await purgeOldGatewayTokens(180, { ...deps, batchSize: 2, maxBatches: 3 })).toBe(6);
    expect(state.tokens).toHaveLength(4);
  });

  test("shouldStop ends the run before the next batch (shutdown)", async () => {
    const backlog: Token[] = Array.from({ length: 10 }, (_, i) => ({ id: i + 1, expires_UTC: daysAgo(400), revoked_UTC: null }));
    const { state, deps } = fakeDb(backlog, []);
    let batches = 0;
    const counting = { ...deps, transaction: (async (fn) => { batches += 1; return deps.transaction(fn); }) as TokenPurgeDeps["transaction"] };
    expect(await purgeOldGatewayTokens(180, { ...counting, batchSize: 2, shouldStop: () => batches >= 1 })).toBe(2);
    expect(state.tokens).toHaveLength(8);
    expect(await purgeOldGatewayTokens(180, { ...deps, shouldStop: () => true })).toBe(0);
    expect(state.tokens).toHaveLength(8);
  });
});

describe("runGatewayTokenPurge", () => {
  const old: Token[] = [
    { id: 1, expires_UTC: daysAgo(300), revoked_UTC: null },
    { id: 2, expires_UTC: daysAhead(3), revoked_UTC: null }
  ];

  test("logs the count when it deleted something", async () => {
    const { deps } = fakeDb(old, [{ token_id: 1, api_id: 1 }]);
    const lines: string[] = [];
    expect(await runGatewayTokenPurge(180, { ...deps, log: (m) => lines.push(m) })).toBe(1);
    expect(lines).toEqual(["Purged 1 gateway API token(s) revoked or expired more than 180 day(s) ago"]);
  });

  test("logs nothing when nothing was deleted", async () => {
    const { deps } = fakeDb([old[1]], []);
    const lines: string[] = [];
    expect(await runGatewayTokenPurge(180, { ...deps, log: (m) => lines.push(m) })).toBe(0);
    expect(lines).toEqual([]);
  });

  test("retention 0: no database call, nothing logged", async () => {
    const { state, deps } = fakeDb(old, []);
    const lines: string[] = [];
    expect(await runGatewayTokenPurge(0, { ...deps, log: (m) => lines.push(m), logError: (...a) => lines.push(String(a[0])) })).toBe(0);
    expect(state.statements).toEqual([]);
    expect(lines).toEqual([]);
  });

  test("a database failure is logged, not thrown", async () => {
    const { deps } = fakeDb(old, []);
    const errors: unknown[][] = [];
    const failing = {
      ...deps,
      transaction: async () => {
        throw new Error("Lock wait timeout exceeded");
      },
      logError: (...args: unknown[]) => errors.push(args)
    };
    expect(await runGatewayTokenPurge(180, failing)).toBeNull();
    expect(errors).toHaveLength(1);
    expect(errors[0][0]).toBe("gateway token purge failed:");
    expect(String(errors[0][1])).toContain("Lock wait timeout exceeded");
  });
});
