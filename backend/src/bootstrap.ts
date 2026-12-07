// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { bootstrapPasswordProblem, config } from "./config";
import { hashPassword } from "./auth";
import { query, type QueryValue } from "./db/index";
import { dbErrorMessage } from "./db/errors";
import { reportBasePathOverlaps } from "./access";
import { nowUtc } from "./utils/datetime";
import { assertSeedPassword } from "./utils/seedGuard";
import { logSecurityEvent } from "./logging";
import { auditChanges, type AuditChanges } from "./utils/audit";

const GLOBAL_ORG_NAME = "Global";

const LOOKUP_TABLES = {
  organization_statuses: "organization_statuses",
  roles: "roles",
  user_statuses: "user_statuses"
} as const;

async function getIdByName(table: keyof typeof LOOKUP_TABLES, name: string): Promise<number> {
  const data = await query<{ id: number }[]>(`SELECT id FROM ${LOOKUP_TABLES[table]} WHERE name = ?`, [name]);
  if (!data || data.length === 0) {
    throw new Error(`Missing ${table} row for ${name}`);
  }
  return data[0].id;
}

export async function ensureGlobalOrg(): Promise<number> {
  const statusId = await getIdByName("organization_statuses", "active");
  const existingData = await query<{ id: number }[]>("SELECT id FROM organizations WHERE name = ?", [GLOBAL_ORG_NAME]);
  if (existingData && existingData.length > 0) {
    return existingData[0].id;
  }

  const now = nowUtc();
  await query(
    "INSERT INTO organizations (name, status_id, created_UTC, updated_UTC) VALUES (?, ?, ?, ?)",
    [GLOBAL_ORG_NAME, statusId, now, now]
  );
  const rows = await query<{ id: number }[]>("SELECT id FROM organizations WHERE name = ?", [GLOBAL_ORG_NAME]);
  return rows[0].id;
}

async function waitForDb(): Promise<void> {
  const retries = Number.parseInt(process.env.DB_WAIT_RETRIES ?? "60", 10);
  const delayMs = Number.parseInt(process.env.DB_WAIT_DELAY_MS ?? "2000", 10);
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      await query("SELECT 1");
      return;
    } catch (error) {
      if (attempt === retries) {
        throw new Error("Database not ready after retries");
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

export const BOOTSTRAP_USERNAME = "global-admin";

export type BootstrapOutcome = "disabled" | "admin_exists" | "username_taken" | "created";

export type BootstrapDeps = {
  query: <T>(sqlText: string, params?: QueryValue[]) => Promise<T>;
  hashPassword: (password: string) => Promise<string>;
  audit: (entry: { organizationId: number | null; userId: number | null; actionCode: string; entityName: string; entityId: number | null; metadata?: Record<string, unknown>; changes?: AuditChanges | null }) => Promise<void>;
};

const defaultDeps: BootstrapDeps = {
  query: (sqlText, params) => query(sqlText, params),
  hashPassword,
  audit: logSecurityEvent
};

/**
 * Creates the bootstrap `global-admin` account, and only when the system has no
 * active global admin at all. It never changes an existing account: an archived
 * or demoted global-admin stays that way across restarts. The new account must
 * change its password before it can use any other admin route.
 */
export async function ensureBootstrapAdmin(
  globalOrgId: number,
  options: { enabled?: boolean; password?: string; deps?: BootstrapDeps } = {}
): Promise<BootstrapOutcome> {
  const enabled = options.enabled ?? config.bootstrapAdmin;
  if (!enabled) {
    return "disabled";
  }
  const deps = options.deps ?? defaultDeps;

  const activeAdmins = await deps.query<{ id: number }[]>(
    "SELECT u.id FROM users u JOIN roles r ON u.role_id = r.id JOIN user_statuses us ON u.status_id = us.id WHERE r.name = 'global_admin' AND us.name = 'active' LIMIT 1"
  );
  if (activeAdmins && activeAdmins.length > 0) {
    return "admin_exists";
  }

  const existing = await deps.query<{ id: number }[]>("SELECT id FROM users WHERE username = ?", [BOOTSTRAP_USERNAME]);
  if (existing && existing.length > 0) {
    // Archived or demoted on purpose: do not re-activate or re-promote it.
    console.warn(
      `WARN no active global admin exists and user '${BOOTSTRAP_USERNAME}' is not one; bootstrap leaves it unchanged. Restore access through the database (see docs/operations.md).`
    );
    return "username_taken";
  }

  const roleRows = await deps.query<{ id: number }[]>("SELECT id FROM roles WHERE name = ?", ["global_admin"]);
  const statusRows = await deps.query<{ id: number }[]>("SELECT id FROM user_statuses WHERE name = ?", ["active"]);
  if (!roleRows?.length || !statusRows?.length) {
    throw new Error("Missing global_admin role or active user status");
  }

  const bootstrapPassword = options.password ?? config.bootstrapPassword;
  const problem = bootstrapPasswordProblem(bootstrapPassword);
  if (problem) {
    throw new Error(`Cannot create '${BOOTSTRAP_USERNAME}': ${problem}`);
  }
  const passwordHash = await deps.hashPassword(bootstrapPassword);
  const now = nowUtc();
  await deps.query(
    "INSERT INTO users (username, password_hash, organization_id, role_id, status_id, must_change_password, created_UTC, updated_UTC) VALUES (?, ?, ?, ?, ?, 1, ?, ?)",
    [BOOTSTRAP_USERNAME, passwordHash, globalOrgId, roleRows[0].id, statusRows[0].id, now, now]
  );
  const created = await deps.query<{ id: number }[]>("SELECT id FROM users WHERE username = ?", [BOOTSTRAP_USERNAME]);
  const userId = created?.[0]?.id ?? null;
  await deps.audit({
    organizationId: globalOrgId,
    userId,
    actionCode: "BOOTSTRAP_ADMIN_CREATE",
    entityName: "user",
    entityId: userId,
    // Not "mustChangePassword": keys containing "password" are redacted.
    metadata: { username: BOOTSTRAP_USERNAME, forcedChange: true },
    changes: auditChanges(null, {
      username: BOOTSTRAP_USERNAME,
      organizationId: globalOrgId,
      role: "global_admin",
      status: "active",
      forcedChange: true,
      // Redacted by auditChanges: records only that a password was set.
      password: passwordHash
    })
  });
  console.log(`Created bootstrap user '${BOOTSTRAP_USERNAME}'; it must change its password at first login.`);
  return "created";
}

export async function runBootstrap(): Promise<void> {
  await waitForDb();
  const globalOrgId = await ensureGlobalOrg();
  await ensureBootstrapAdmin(globalOrgId);

  const seedRequested = config.seedData || config.seedAccessLogs;
  const seedAllowed = process.env.NODE_ENV !== "production" || process.env.ALLOW_SEED === "true";
  if (seedRequested && !seedAllowed) {
    console.warn("Ignoring SEED_DATA/SEED_ACCESS_LOGS because NODE_ENV=production. Use a one-shot seed with ALLOW_SEED=true.");
  }

  if (seedRequested && seedAllowed && config.seedData) {
    assertSeedPassword();
    const { seedDevData } = await import("./scripts/seed");
    await seedDevData(globalOrgId);
  }

  if (seedRequested && seedAllowed && config.seedAccessLogs) {
    const { seedAccessLogs } = await import("./scripts/seed");
    await seedAccessLogs(config.accessWindowTimeZone);
  }

  // Report cross-org base-path overlaps left over from before ownership checks.
  // Detection only: it never blocks startup, and the gateway refuses affected requests.
  try {
    const overlaps = await reportBasePathOverlaps();
    if (overlaps.length > 0) {
      console.warn(`WARN ${overlaps.length} cross-org base-path overlap(s) found; see docs/operations.md`);
    }
  } catch (error) {
    console.warn("WARN base-path overlap check failed:", dbErrorMessage(error));
  }
}
