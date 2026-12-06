// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { readFileSync } from "node:fs";

const BLOCKED_SEED_PASSWORDS = new Set([
  "",
  "010203!@",
  "change_me",
  "change_this_to_a_unique_strong_password",
  "change_this_for_seeded_users"
]);

export function assertSeedAllowed(env: NodeJS.ProcessEnv = process.env): void {
  if (env.NODE_ENV === "production" && env.ALLOW_SEED !== "true") {
    throw new Error("Refusing to seed when NODE_ENV=production");
  }
}

// The bootstrap admin password may arrive as a mounted Podman secret
// (BOOTSTRAP_ADMIN_PASSWORD_FILE) rather than a plain variable.
function bootstrapPassword(env: NodeJS.ProcessEnv): string {
  const file = env.BOOTSTRAP_ADMIN_PASSWORD_FILE?.trim();
  if (file) {
    try {
      return readFileSync(file, "utf8").trim();
    } catch (error) {
      throw new Error(`BOOTSTRAP_ADMIN_PASSWORD_FILE (${file}) could not be read: ${(error as Error).message}`);
    }
  }
  return env.BOOTSTRAP_ADMIN_PASSWORD?.trim() ?? "";
}

export function assertSeedPassword(env: NodeJS.ProcessEnv = process.env): string {
  assertSeedAllowed(env);
  const password = env.SEED_USER_PASSWORD?.trim() || bootstrapPassword(env);
  if (BLOCKED_SEED_PASSWORDS.has(password)) {
    throw new Error("SEED_USER_PASSWORD must be set to a non-default value");
  }
  return password;
}
