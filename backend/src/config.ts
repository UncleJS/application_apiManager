import { readFileSync } from "node:fs";

const BLOCKED_PASSWORDS = new Set([
  "",
  "010203!@",
  "change_me",
  "change_this_to_a_unique_strong_password",
  "change_this_for_seeded_users"
]);

const BLOCKED_DB_PASSWORDS = new Set(["", "change_me", "api_manager_password", "010203!@", "root_password"]);

// A secret comes from <NAME>_FILE (a Podman secret mounted as a file) when that
// is set, else from the plain <NAME> environment variable. A trailing newline
// in the file is ignored. An unreadable file is a startup error, not a silent
// fallback to a default.
function readSecret(name: string): string | undefined {
  const file = process.env[`${name}_FILE`]?.trim();
  if (file) {
    try {
      return readFileSync(file, "utf8").replace(/\r?\n$/, "");
    } catch (error) {
      throw new Error(`${name}_FILE (${file}) could not be read: ${(error as Error).message}`);
    }
  }
  return process.env[name];
}

// BOOTSTRAP_ADMIN is on unless it is "false" in any case (matches the scripts).
const bootstrapAdminEnabled = (process.env.BOOTSTRAP_ADMIN ?? "").trim().toLowerCase() !== "false";

function resolveBootstrapPassword(): string {
  if (!bootstrapAdminEnabled) {
    return "";
  }
  const configured = readSecret("BOOTSTRAP_ADMIN_PASSWORD")?.trim() ?? "";

  if (BLOCKED_PASSWORDS.has(configured)) {
    throw new Error("BOOTSTRAP_ADMIN_PASSWORD must be set to a non-default value when bootstrap admin is enabled");
  }

  return configured;
}

function resolveDbPassword(): string {
  const password = readSecret("DB_PASSWORD") ?? "";
  if (process.env.NODE_ENV === "production" && BLOCKED_DB_PASSWORDS.has(password)) {
    throw new Error("DB_PASSWORD must be set to a non-default value in production");
  }
  return password || "api_manager_password";
}

function adminOrigin(): string {
  const value = (process.env.CORS_ORIGIN ?? "").trim().replace(/\/+$/, "");
  return value || "https://admin.localhost:1100";
}

export const config = {
  env: process.env.NODE_ENV ?? "development",
  host: process.env.HOST ?? "0.0.0.0",
  port: Number.parseInt(process.env.PORT ?? "3001", 10),
  db: {
    host: process.env.DB_HOST ?? "127.0.0.1",
    port: Number.parseInt(process.env.DB_PORT ?? "3306", 10),
    user: process.env.DB_USER ?? "api_manager",
    password: resolveDbPassword(),
    database: process.env.DB_DATABASE ?? "api_manager"
  },
  // Gateway listener: serves ONLY proxied APIs, on its own port, so a request
  // for the admin API can never reach the proxy (and the reverse).
  gatewayPort: Number.parseInt(process.env.GATEWAY_PORT ?? "3002", 10),
  // The admin origin (UI + /api). Used for CORS and for the CSRF Origin check,
  // and as the target of the gateway's HTML login redirect.
  corsOrigin: adminOrigin(),
  adminOrigin: adminOrigin(),
  seedData: process.env.SEED_DATA === "true",
  seedAccessLogs: process.env.SEED_ACCESS_LOGS === "true",
  bootstrapAdmin: bootstrapAdminEnabled,
  bootstrapPassword: resolveBootstrapPassword(),
  sessionIdleSeconds: Number.parseInt(process.env.SESSION_IDLE_SECONDS ?? "3600", 10),
  sessionHardMaxSeconds: Number.parseInt(process.env.SESSION_HARD_MAX_SECONDS ?? "10800", 10),
  proxyMaxRequestBytes: Number.parseInt(process.env.PROXY_MAX_REQUEST_BYTES ?? "10485760", 10),
  proxyMaxResponseBytes: Number.parseInt(process.env.PROXY_MAX_RESPONSE_BYTES ?? "10485760", 10),
  proxyTimeoutMs: Number.parseInt(process.env.PROXY_TIMEOUT_MS ?? "30000", 10),
  docsEnabled: process.env.DOCS_ENABLED === "true"
};
