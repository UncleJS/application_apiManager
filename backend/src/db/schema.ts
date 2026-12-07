// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import {
  mysqlTable,
  int,
  bigint,
  char,
  varchar,
  tinyint,
  datetime,
  time,
  text,
  index,
  uniqueIndex,
  foreignKey,
  customType
} from "drizzle-orm/mysql-core";

// This file must describe exactly what the migrations create on MariaDB,
// because drizzle-kit diffs it against the newest snapshot in meta/ to write new
// migrations (see "Database migrations" in docs/operations.md). So:
// - unique() takes the key name MariaDB gave the inline UNIQUE (the column name);
// - foreign keys are RESTRICT, MariaDB's default for the plain REFERENCES clauses;
// - only the defaults and indexes the migrations declare are listed here.

// VARCHAR(200) with a binary collation: exact, case-sensitive comparisons and
// unique index (migration 0003). Drizzle's varchar() has no collation option.
const binaryVarchar200 = customType<{ data: string }>({
  dataType() {
    return "varchar(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin";
  }
});

// ── lookup tables ─────────────────────────────────────────────────────────────

export const roles = mysqlTable("roles", {
  id: int("id").autoincrement().primaryKey(),
  name: varchar("name", { length: 50 }).notNull().unique("name")
});

export const userStatuses = mysqlTable("user_statuses", {
  id: int("id").autoincrement().primaryKey(),
  name: varchar("name", { length: 50 }).notNull().unique("name")
});

export const organizationStatuses = mysqlTable("organization_statuses", {
  id: int("id").autoincrement().primaryKey(),
  name: varchar("name", { length: 50 }).notNull().unique("name")
});

export const denyReasons = mysqlTable("deny_reasons", {
  id: int("id").autoincrement().primaryKey(),
  code: varchar("code", { length: 80 }).notNull().unique("code"),
  message: varchar("message", { length: 255 }).notNull()
});

export const auditActions = mysqlTable("audit_actions", {
  id: int("id").autoincrement().primaryKey(),
  code: varchar("code", { length: 80 }).notNull().unique("code")
});

export const auditEntities = mysqlTable("audit_entities", {
  id: int("id").autoincrement().primaryKey(),
  name: varchar("name", { length: 80 }).notNull().unique("name")
});

// ── organizations ─────────────────────────────────────────────────────────────

export const organizations = mysqlTable(
  "organizations",
  {
    id: int("id").autoincrement().primaryKey(),
    name: varchar("name", { length: 120 }).notNull().unique("name"),
    statusId: int("status_id").notNull(),
    createdUtc: datetime("created_UTC").notNull(),
    updatedUtc: datetime("updated_UTC").notNull()
  },
  (t) => ({
    fkOrgStatus: foreignKey({
      name: "fk_org_status",
      columns: [t.statusId],
      foreignColumns: [organizationStatuses.id]
    })
      .onDelete("restrict")
      .onUpdate("restrict")
  })
);

// ── users ─────────────────────────────────────────────────────────────────────

export const users = mysqlTable(
  "users",
  {
    id: int("id").autoincrement().primaryKey(),
    username: varchar("username", { length: 120 }).notNull().unique("username"),
    passwordHash: varchar("password_hash", { length: 255 }).notNull(),
    organizationId: int("organization_id").notNull(),
    roleId: int("role_id").notNull(),
    statusId: int("status_id").notNull(),
    // Set for the bootstrap admin; cleared by POST /auth/password (migration 0004).
    mustChangePassword: tinyint("must_change_password").notNull().default(0),
    createdUtc: datetime("created_UTC").notNull(),
    updatedUtc: datetime("updated_UTC").notNull()
  },
  (t) => ({
    fkUserOrg: foreignKey({
      name: "fk_user_org",
      columns: [t.organizationId],
      foreignColumns: [organizations.id]
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    fkUserRole: foreignKey({
      name: "fk_user_role",
      columns: [t.roleId],
      foreignColumns: [roles.id]
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    fkUserStatus: foreignKey({
      name: "fk_user_status",
      columns: [t.statusId],
      foreignColumns: [userStatuses.id]
    })
      .onDelete("restrict")
      .onUpdate("restrict")
  })
);

// ── sessions ──────────────────────────────────────────────────────────────────

export const sessions = mysqlTable(
  "sessions",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    sessionTokenHash: char("session_token_hash", { length: 64 }).notNull(),
    userId: int("user_id").notNull(),
    createdUtc: datetime("created_UTC").notNull(),
    lastActivityUtc: datetime("last_activity_UTC").notNull(),
    expiresUtc: datetime("expires_UTC").notNull(),
    revokedUtc: datetime("revoked_UTC"),
    userAgent: varchar("user_agent", { length: 255 }),
    clientIp: varchar("client_ip", { length: 64 })
  },
  (t) => ({
    uqSessionHash: uniqueIndex("uq_session_hash").on(t.sessionTokenHash),
    idxSessionUser: index("idx_session_user").on(t.userId),
    idxSessionLastActivity: index("idx_session_last_activity").on(t.lastActivityUtc),
    fkSessionUser: foreignKey({
      name: "fk_session_user",
      columns: [t.userId],
      foreignColumns: [users.id]
    })
      .onDelete("restrict")
      .onUpdate("restrict")
  })
);

// ── api_definitions ───────────────────────────────────────────────────────────

export const apiDefinitions = mysqlTable(
  "api_definitions",
  {
    id: int("id").autoincrement().primaryKey(),
    organizationId: int("organization_id").notNull(),
    name: varchar("name", { length: 120 }).notNull(),
    basePath: binaryVarchar200("base_path").notNull(),
    targetUrl: varchar("target_url", { length: 500 }).notNull(),
    isPublic: tinyint("is_public").notNull().default(0),
    isEnabled: tinyint("is_enabled").notNull().default(1),
    alwaysOn: tinyint("always_on").notNull().default(0),
    createdUtc: datetime("created_UTC").notNull(),
    updatedUtc: datetime("updated_UTC").notNull()
  },
  (t) => ({
    idxApiOrg: index("idx_api_org").on(t.organizationId),
    uqApiBasePath: uniqueIndex("uq_api_base_path").on(t.basePath),
    fkApiOrg: foreignKey({
      name: "fk_api_org",
      columns: [t.organizationId],
      foreignColumns: [organizations.id]
    })
      .onDelete("restrict")
      .onUpdate("restrict")
  })
);

// ── user_api_permissions ──────────────────────────────────────────────────────

export const userApiPermissions = mysqlTable(
  "user_api_permissions",
  {
    id: int("id").autoincrement().primaryKey(),
    userId: int("user_id").notNull(),
    apiId: int("api_id").notNull(),
    createdUtc: datetime("created_UTC").notNull()
  },
  (t) => ({
    uqUserApi: uniqueIndex("uq_user_api").on(t.userId, t.apiId),
    fkPermUser: foreignKey({
      name: "fk_perm_user",
      columns: [t.userId],
      foreignColumns: [users.id]
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    fkPermApi: foreignKey({
      name: "fk_perm_api",
      columns: [t.apiId],
      foreignColumns: [apiDefinitions.id]
    })
      .onDelete("restrict")
      .onUpdate("restrict")
  })
);

// ── access_windows ────────────────────────────────────────────────────────────

export const accessWindows = mysqlTable(
  "access_windows",
  {
    id: int("id").autoincrement().primaryKey(),
    subjectType: varchar("subject_type", { length: 10 }).notNull(),
    subjectId: int("subject_id").notNull(),
    dayOfWeek: tinyint("day_of_week").notNull(),
    startTime: time("start_time").notNull(),
    endTime: time("end_time").notNull(),
    isActive: tinyint("is_active").notNull().default(1),
    createdUtc: datetime("created_UTC").notNull()
  },
  (t) => ({
    idxWindowsSubject: index("idx_windows_subject").on(t.subjectType, t.subjectId)
  })
);

// ── gateway_tokens (migration 0006) ───────────────────────────────────────────
// Scoped, revocable credentials for the gateway. Only the SHA-256 of the token
// is stored; token_prefix is the public, unique lookup key shown in the UI.

export const gatewayTokens = mysqlTable(
  "gateway_tokens",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    userId: int("user_id").notNull(),
    organizationId: int("organization_id").notNull(),
    name: varchar("name", { length: 100 }).notNull(),
    tokenPrefix: varchar("token_prefix", { length: 32 }).notNull(),
    tokenHash: char("token_hash", { length: 64 }).notNull(),
    createdUtc: datetime("created_UTC").notNull(),
    expiresUtc: datetime("expires_UTC").notNull(),
    lastUsedUtc: datetime("last_used_UTC"),
    revokedUtc: datetime("revoked_UTC"),
    revokedByUserId: int("revoked_by_user_id")
  },
  (t) => ({
    uqGatewayTokenPrefix: uniqueIndex("uq_gateway_token_prefix").on(t.tokenPrefix),
    idxGatewayTokenUser: index("idx_gateway_token_user").on(t.userId),
    idxGatewayTokenOrg: index("idx_gateway_token_org").on(t.organizationId),
    fkGatewayTokenUser: foreignKey({
      name: "fk_gateway_token_user",
      columns: [t.userId],
      foreignColumns: [users.id]
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    fkGatewayTokenOrg: foreignKey({
      name: "fk_gateway_token_org",
      columns: [t.organizationId],
      foreignColumns: [organizations.id]
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    fkGatewayTokenRevokedBy: foreignKey({
      name: "fk_gateway_token_revoked_by",
      columns: [t.revokedByUserId],
      foreignColumns: [users.id]
    })
      .onDelete("restrict")
      .onUpdate("restrict")
  })
);

// The APIs a token may call (its scopes). Effective access is these AND what
// the owner can reach at request time.
export const gatewayTokenApis = mysqlTable(
  "gateway_token_apis",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    tokenId: bigint("token_id", { mode: "number" }).notNull(),
    apiId: int("api_id").notNull()
  },
  (t) => ({
    uqGatewayTokenApi: uniqueIndex("uq_gateway_token_api").on(t.tokenId, t.apiId),
    idxGatewayTokenApiApi: index("idx_gateway_token_api_api").on(t.apiId),
    fkGatewayTokenApiToken: foreignKey({
      name: "fk_gateway_token_api_token",
      columns: [t.tokenId],
      foreignColumns: [gatewayTokens.id]
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    fkGatewayTokenApiApi: foreignKey({
      name: "fk_gateway_token_api_api",
      columns: [t.apiId],
      foreignColumns: [apiDefinitions.id]
    })
      .onDelete("restrict")
      .onUpdate("restrict")
  })
);

// ── access_logs ───────────────────────────────────────────────────────────────

export const accessLogs = mysqlTable(
  "access_logs",
  {
    id: int("id").autoincrement().primaryKey(),
    organizationId: int("organization_id").notNull(),
    userId: int("user_id"),
    apiId: int("api_id").notNull(),
    method: varchar("method", { length: 10 }).notNull(),
    path: varchar("path", { length: 500 }).notNull(),
    status: int("status").notNull(),
    // No DEFAULT in the DB, except response_header_bytes; the app always sets them.
    requestBytes: int("request_bytes").notNull(),
    responseBytes: int("response_bytes").notNull(),
    responseHeaderBytes: int("response_header_bytes").notNull().default(0),
    durationMs: int("duration_ms").notNull(),
    clientIp: varchar("client_ip", { length: 64 }).notNull(),
    denyReasonId: int("deny_reason_id"),
    createdUtc: datetime("created_UTC").notNull(),
    // The gateway API token the request was made with (migration 0006), else
    // NULL. Indexed, no foreign key (see below).
    gatewayTokenId: bigint("gateway_token_id", { mode: "number" })
  },
  (t) => ({
    idxAccessOrgTime: index("idx_access_org_time").on(t.organizationId, t.createdUtc),
    idxAccessUserTime: index("idx_access_user_time").on(t.userId, t.createdUtc),
    idxAccessTime: index("idx_access_time").on(t.createdUtc),
    idxAccessGatewayToken: index("idx_access_gateway_token").on(t.gatewayTokenId),
    fkAccessOrg: foreignKey({
      name: "fk_access_org",
      columns: [t.organizationId],
      foreignColumns: [organizations.id]
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    fkAccessUser: foreignKey({
      name: "fk_access_user",
      columns: [t.userId],
      foreignColumns: [users.id]
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    fkAccessApi: foreignKey({
      name: "fk_access_api",
      columns: [t.apiId],
      foreignColumns: [apiDefinitions.id]
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    fkAccessReason: foreignKey({
      name: "fk_access_reason",
      columns: [t.denyReasonId],
      foreignColumns: [denyReasons.id]
    })
      .onDelete("restrict")
      .onUpdate("restrict")
    // gateway_token_id has an index but deliberately no foreign key: adding
    // one to a large access_logs forces an ALGORITHM=COPY rebuild, and old
    // revoked/expired tokens must stay purgeable while their log rows remain.
  })
);

// ── audit_logs ────────────────────────────────────────────────────────────────

export const auditLogs = mysqlTable(
  "audit_logs",
  {
    id: int("id").autoincrement().primaryKey(),
    // Nullable since migration 0004: auth events may have no user or organization.
    organizationId: int("organization_id"),
    userId: int("user_id"),
    actionId: int("action_id").notNull(),
    entityId: int("entity_id").notNull(),
    metadataJson: text("metadata_json").notNull(),
    createdUtc: datetime("created_UTC").notNull(),
    // Migration 0009. The id of the changed row in the table named by
    // entity_id (a user, org, API, ...); no foreign key, it points at
    // different tables. NULL for events with no single target (login).
    targetId: int("target_id"),
    // Migration 0009. {"field": {"before": x, "after": y}} for the fields the
    // action changed (utils/audit.ts auditChanges); NULL for events that
    // change no data and for rows written before 0009.
    changesJson: text("changes_json")
  },
  (t) => ({
    // Migration 0008: one organisation's audit rows, newest first. Also serves
    // fk_audit_org (organization_id is its leading column).
    idxAuditOrgTime: index("idx_audit_org_time").on(t.organizationId, t.createdUtc),
    // Migration 0009: all audit rows newest first (global admins, no org filter).
    idxAuditTime: index("idx_audit_time").on(t.createdUtc),
    fkAuditOrg: foreignKey({
      name: "fk_audit_org",
      columns: [t.organizationId],
      foreignColumns: [organizations.id]
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    fkAuditUser: foreignKey({
      name: "fk_audit_user",
      columns: [t.userId],
      foreignColumns: [users.id]
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    fkAuditAction: foreignKey({
      name: "fk_audit_action",
      columns: [t.actionId],
      foreignColumns: [auditActions.id]
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    fkAuditEntity: foreignKey({
      name: "fk_audit_entity",
      columns: [t.entityId],
      foreignColumns: [auditEntities.id]
    })
      .onDelete("restrict")
      .onUpdate("restrict")
  })
);
