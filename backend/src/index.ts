// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { assertValidConfig, config } from "./config";
import { runBootstrap } from "./bootstrap";
import { adminServeOptions, createAdminApp, createGatewayApp, gatewayServeOptions } from "./app";
import { pool } from "./db/client";
import { dbErrorMessage, loggableError } from "./db/errors";
import { runGatewayTokenPurge } from "./gatewayTokens";
import { purgeSessions } from "./sessions";
import { loginLimiter } from "./utils/loginLimit";

// Flipped true once bootstrap completes and the server is listening; gates /readyz.
let ready = false;

/**
 * Periodic housekeeping, at startup and every SESSION_PURGE_INTERVAL_SECONDS:
 * old session rows, old gateway API tokens and stale login-limit buckets.
 */
type Housekeeping = { stop: () => Promise<void> };

/**
 * Longest wait on shutdown for a housekeeping run in progress, well under the
 * unit's TimeoutStopSec (30 s). The token purge stops between batches once
 * shutdown starts, so normally this is one short batch.
 */
const HOUSEKEEPING_STOP_WAIT_MS = 10_000;

function startHousekeeping(): Housekeeping {
  // One run at a time: a slow run (a large token purge) is not overlapped by
  // the next tick, which is skipped instead.
  let current: Promise<void> | null = null;
  let stopping = false;
  const tick = () => {
    if (current) {
      console.log("housekeeping: previous run still going, skipping this tick");
      return;
    }
    current = run()
      .catch((error) => { console.error("housekeeping failed:", loggableError(error)); })
      .finally(() => { current = null; });
  };
  const run = async () => {
    try {
      const removed = await purgeSessions();
      if (removed > 0) {
        console.log(`Purged ${removed} expired or revoked session(s)`);
      }
    } catch (error) {
      console.error("session purge failed:", dbErrorMessage(error));
    }
    // Logs its own count and failures; never throws.
    await runGatewayTokenPurge(config.gatewayTokenRetentionDays, { shouldStop: () => stopping });
    loginLimiter.sweep();
  };
  tick();
  const timer = setInterval(tick, config.sessionPurgeIntervalSeconds * 1000);
  timer.unref?.();
  return {
    // Stop the timer, ask a run in progress to stop after its current batch,
    // and wait for it (bounded) before the pool closes.
    stop: async () => {
      stopping = true;
      clearInterval(timer);
      if (!current) return;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        current,
        new Promise<void>((resolve) => { timeout = setTimeout(resolve, HOUSEKEEPING_STOP_WAIT_MS); })
      ]);
      clearTimeout(timeout);
    }
  };
}

async function start() {
  // Refuse to start on a bad setting rather than run with a limit disabled.
  assertValidConfig();
  await runBootstrap();

  // Admin API (behind the admin host's /api) and the gateway (behind the gateway
  // host) listen on separate ports; see app.ts.
  const admin = createAdminApp({ isReady: () => ready }).listen({
    port: config.port,
    hostname: config.host,
    ...adminServeOptions()
  });
  const gateway = createGatewayApp().listen({
    port: config.gatewayPort,
    hostname: config.host,
    ...gatewayServeOptions()
  });

  console.log(`API Manager admin API listening at http://${config.host}:${config.port}`);
  console.log(`API Manager gateway listening at http://${config.host}:${config.gatewayPort}`);
  console.log(
    config.docsEnabled
      ? "Swagger is enabled at /docs on the admin API"
      : "Swagger is disabled. Set DOCS_ENABLED=true to expose /docs"
  );

  const housekeeping = startHousekeeping();
  ready = true;

  // Graceful shutdown: stop accepting new requests, give in-flight work a brief
  // moment, then close the DB pool so connections drain cleanly. The Quadlet unit
  // sets TimeoutStopSec, which bounds how long systemd waits for this.
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    ready = false;
    console.log(`Received ${signal}, shutting down gracefully…`);
    try {
      await Promise.all([admin.stop(), gateway.stop(), housekeeping.stop()]);
      await pool.end();
    } catch (error) {
      console.error("Error during shutdown:", dbErrorMessage(error));
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

start().catch((error) => {
  console.error(loggableError(error));
  process.exit(1);
});
