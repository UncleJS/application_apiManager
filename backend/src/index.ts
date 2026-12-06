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
function startHousekeeping(): ReturnType<typeof setInterval> {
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
    await runGatewayTokenPurge(config.gatewayTokenRetentionDays);
    loginLimiter.sweep();
  };
  void run();
  const timer = setInterval(() => void run(), config.sessionPurgeIntervalSeconds * 1000);
  timer.unref?.();
  return timer;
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
    clearInterval(housekeeping);
    console.log(`Received ${signal}, shutting down gracefully…`);
    try {
      await Promise.all([admin.stop(), gateway.stop()]);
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
