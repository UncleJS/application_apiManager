// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { readFileSync } from "node:fs";
import { defineConfig } from "drizzle-kit";

// Migrations run as the migrator account: install.sh mounts its password as a
// Podman secret and sets DB_PASSWORD_FILE. Plain DB_PASSWORD still works.
function dbPassword(): string {
  const file = process.env.DB_PASSWORD_FILE?.trim();
  if (file) return readFileSync(file, "utf8").replace(/\r?\n$/, "");
  return process.env.DB_PASSWORD ?? "";
}

export default defineConfig({
  schema: "./src/db/schema.ts",
  out: "./src/db/migrations",
  dialect: "mysql",
  dbCredentials: {
    host: process.env.DB_HOST ?? "127.0.0.1",
    port: Number(process.env.DB_PORT ?? "3306"),
    user: process.env.DB_USER ?? "api_manager",
    password: dbPassword(),
    database: process.env.DB_DATABASE ?? "api_manager"
  }
});
