// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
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

export const DEFAULT_ACCESS_WINDOW_TZ = "Africa/Johannesburg";

/**
 * True for an IANA time zone name the runtime knows (e.g. "Europe/Berlin",
 * "UTC"). Fixed offsets such as "+02:00" are refused: they have no DST rules
 * and are not IANA names.
 */
export function isValidIanaTimeZone(zone: string): boolean {
  if (!zone || /^[+-]/.test(zone) || /^\d/.test(zone)) {
    return false;
  }
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

// The runtime's canonical spelling ("europe/berlin" -> "Europe/Berlin"); an
// invalid name is kept as given, so validateConfig reports it.
function accessWindowTimeZone(): string {
  const zone = (process.env.ACCESS_WINDOW_TZ ?? "").trim() || DEFAULT_ACCESS_WINDOW_TZ;
  if (!isValidIanaTimeZone(zone)) {
    return zone;
  }
  return new Intl.DateTimeFormat("en-GB", { timeZone: zone }).resolvedOptions().timeZone;
}

/**
 * A non-negative whole number from the environment: digits only (surrounding
 * spaces allowed). Unset gives the default. Anything else (`0.5`, `30d`,
 * `1e3`, empty) gives NaN, which validateConfig rejects at startup, instead of
 * parseInt quietly reading `0.5` as 0 and turning a feature off.
 */
export function strictIntEnv(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const text = raw.trim();
  return /^\d+$/.test(text) ? Number(text) : Number.NaN;
}

/**
 * A true/false environment variable (any case). Unset or empty gives the
 * default; any other value gives null, which validateConfig reports.
 */
function booleanEnv(name: string, fallback: boolean): boolean | null {
  const value = (process.env[name] ?? "").trim().toLowerCase();
  if (!value) {
    return fallback;
  }
  if (value === "true") {
    return true;
  }
  if (value === "false") {
    return false;
  }
  return null;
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
  docsEnabled: process.env.DOCS_ENABLED === "true",
  // ── Phase 2 hardening limits (checked by validateConfig below) ──────────────
  adminMaxRequestBytes: Number.parseInt(process.env.ADMIN_MAX_REQUEST_BYTES ?? "1048576", 10),
  proxyMaxConcurrency: Number.parseInt(process.env.PROXY_MAX_CONCURRENCY ?? "64", 10),
  // Whole-body deadline for a proxied request body; slower uploads get 408.
  proxyBodyTimeoutMs: Number.parseInt(process.env.PROXY_BODY_TIMEOUT_MS ?? "15000", 10),
  sessionTouchIntervalSeconds: Number.parseInt(process.env.SESSION_TOUCH_INTERVAL_SECONDS ?? "60", 10),
  sessionPurgeIntervalSeconds: Number.parseInt(process.env.SESSION_PURGE_INTERVAL_SECONDS ?? "3600", 10),
  // Public gateway origin, refused as a proxy target (loop guard). Optional.
  gatewayOrigin: (process.env.GATEWAY_ORIGIN ?? "").trim().replace(/\/+$/, ""),
  // IANA zone the access windows (day of week + start/end time, stored without
  // a zone) are evaluated in. DST follows the zone's own rules.
  accessWindowTimeZone: accessWindowTimeZone(),
  // Gateway API tokens (gatewayTokens.ts). Session tokens on the gateway are
  // deprecated and kept only for backward compatibility.
  gatewayAcceptSessionTokens: booleanEnv("GATEWAY_ACCEPT_SESSION_TOKENS", true),
  gatewayTokenMaxTtlDays: Number.parseInt(process.env.GATEWAY_TOKEN_MAX_TTL_DAYS ?? "90", 10),
  // Revoked or expired gateway tokens are deleted this many days after they
  // ended (housekeeping, every SESSION_PURGE_INTERVAL_SECONDS). 0 = never.
  gatewayTokenRetentionDays: strictIntEnv(process.env.GATEWAY_TOKEN_RETENTION_DAYS, 180)
};

export type AppConfig = typeof config;

export const MIN_BOOTSTRAP_PASSWORD_LENGTH = 16;

/**
 * Startup check: every numeric setting must be a finite, in-range integer, so a
 * typo (NaN) or a negative value can never silently disable a limit. Returns the
 * list of problems; `assertValidConfig` throws on any.
 */
export function validateConfig(cfg: AppConfig): string[] {
  const errors: string[] = [];
  const checks: [string, number, number, number][] = [
    // [ENV name, value, min, max]
    ["PORT", cfg.port, 1, 65535],
    ["GATEWAY_PORT", cfg.gatewayPort, 1, 65535],
    ["DB_PORT", cfg.db.port, 1, 65535],
    ["SESSION_IDLE_SECONDS", cfg.sessionIdleSeconds, 60, 31_536_000],
    ["SESSION_HARD_MAX_SECONDS", cfg.sessionHardMaxSeconds, 60, 31_536_000],
    ["PROXY_MAX_REQUEST_BYTES", cfg.proxyMaxRequestBytes, 0, 1_073_741_824],
    ["PROXY_MAX_RESPONSE_BYTES", cfg.proxyMaxResponseBytes, 0, 1_073_741_824],
    ["PROXY_TIMEOUT_MS", cfg.proxyTimeoutMs, 100, 600_000],
    ["ADMIN_MAX_REQUEST_BYTES", cfg.adminMaxRequestBytes, 1024, 104_857_600],
    ["PROXY_MAX_CONCURRENCY", cfg.proxyMaxConcurrency, 1, 10_000],
    ["PROXY_BODY_TIMEOUT_MS", cfg.proxyBodyTimeoutMs, 100, 600_000],
    ["SESSION_TOUCH_INTERVAL_SECONDS", cfg.sessionTouchIntervalSeconds, 0, 3600],
    ["SESSION_PURGE_INTERVAL_SECONDS", cfg.sessionPurgeIntervalSeconds, 60, 604_800],
    ["GATEWAY_TOKEN_MAX_TTL_DAYS", cfg.gatewayTokenMaxTtlDays, 1, 3650],
    // 0 turns the purge off; otherwise at least one day.
    ["GATEWAY_TOKEN_RETENTION_DAYS", cfg.gatewayTokenRetentionDays, 0, 3650]
  ];
  for (const [name, value, min, max] of checks) {
    if (!Number.isInteger(value) || value < min || value > max) {
      errors.push(`${name} must be an integer between ${min} and ${max}`);
    }
  }
  if (cfg.gatewayAcceptSessionTokens === null) {
    errors.push("GATEWAY_ACCEPT_SESSION_TOKENS must be true or false");
  }
  if (Number.isInteger(cfg.port) && cfg.port === cfg.gatewayPort) {
    errors.push("PORT and GATEWAY_PORT must differ");
  }
  if (
    Number.isInteger(cfg.sessionTouchIntervalSeconds) &&
    Number.isInteger(cfg.sessionIdleSeconds) &&
    cfg.sessionTouchIntervalSeconds * 2 > cfg.sessionIdleSeconds
  ) {
    errors.push("SESSION_TOUCH_INTERVAL_SECONDS must be at most half of SESSION_IDLE_SECONDS");
  }
  if (!isValidIanaTimeZone(cfg.accessWindowTimeZone)) {
    errors.push(`ACCESS_WINDOW_TZ must be an IANA time zone name such as ${DEFAULT_ACCESS_WINDOW_TZ} or Europe/Berlin`);
  }
  for (const [name, value] of [["CORS_ORIGIN", cfg.adminOrigin], ["GATEWAY_ORIGIN", cfg.gatewayOrigin]] as const) {
    if (!value) {
      continue;
    }
    try {
      new URL(value);
    } catch {
      errors.push(`${name} must be an absolute URL`);
    }
  }
  return errors;
}

/**
 * Problems with the bootstrap password, or null. Enforced only when bootstrap
 * actually creates the account; at startup a bad value is just a warning,
 * because an install that already has an admin never uses it.
 */
export function bootstrapPasswordProblem(password: string): string | null {
  if (password.length < MIN_BOOTSTRAP_PASSWORD_LENGTH) {
    return `BOOTSTRAP_ADMIN_PASSWORD must be at least ${MIN_BOOTSTRAP_PASSWORD_LENGTH} characters`;
  }
  if (Buffer.byteLength(password, "utf8") > 72) {
    return "BOOTSTRAP_ADMIN_PASSWORD must be at most 72 bytes (the bcrypt limit)";
  }
  return null;
}

/** Non-fatal startup warnings. */
export function configWarnings(cfg: AppConfig): string[] {
  const warnings: string[] = [];
  const problem = cfg.bootstrapAdmin ? bootstrapPasswordProblem(cfg.bootstrapPassword) : null;
  if (problem) {
    warnings.push(`${problem}; bootstrap will refuse to create global-admin with it`);
  }
  return warnings;
}

export function assertValidConfig(cfg: AppConfig = config): void {
  const errors = validateConfig(cfg);
  if (errors.length > 0) {
    throw new Error(`Invalid configuration:\n- ${errors.join("\n- ")}`);
  }
  for (const warning of configWarnings(cfg)) {
    console.warn(`WARN ${warning}`);
  }
}
