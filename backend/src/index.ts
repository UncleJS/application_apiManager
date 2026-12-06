import { config } from "./config";
import { runBootstrap } from "./bootstrap";
import { createAdminApp, createGatewayApp } from "./app";
import { pool } from "./db/client";

// Flipped true once bootstrap completes and the server is listening; gates /readyz.
let ready = false;

async function start() {
  await runBootstrap();

  // Admin API (behind the admin host's /api) and the gateway (behind the gateway
  // host) listen on separate ports; see app.ts.
  const admin = createAdminApp({ isReady: () => ready }).listen({
    port: config.port,
    hostname: config.host
  });
  const gateway = createGatewayApp().listen({
    port: config.gatewayPort,
    hostname: config.host
  });

  console.log(`API Manager admin API listening at http://${config.host}:${config.port}`);
  console.log(`API Manager gateway listening at http://${config.host}:${config.gatewayPort}`);
  console.log(
    config.docsEnabled
      ? "Swagger is enabled at /docs on the admin API"
      : "Swagger is disabled. Set DOCS_ENABLED=true to expose /docs"
  );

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
      await Promise.all([admin.stop(), gateway.stop()]);
      await pool.end();
    } catch (error) {
      console.error("Error during shutdown:", error);
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

start().catch((error) => {
  console.error(error);
  process.exit(1);
});
