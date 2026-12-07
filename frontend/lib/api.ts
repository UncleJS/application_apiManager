// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { parseRetryAfter } from "@/lib/password";

// The admin API is only reachable same-origin, through the admin host's /api.
// The backend's CSRF check rejects other origins, so there is no override.
const API_BASE_URL = "/api";

export type ApiError = { message: string; code?: string };

export class RequestError extends Error {
  status: number;
  code?: string;
  /** Server reference for support ("Reference: <id>"), from the body or X-Request-Id. */
  requestId?: string;
  /** Seconds from Retry-After on a 429. */
  retryAfterSeconds?: number;

  constructor(
    message: string,
    status: number,
    code?: string,
    extra: { requestId?: string; retryAfterSeconds?: number } = {}
  ) {
    super(message);
    this.name = "RequestError";
    this.status = status;
    this.code = code;
    this.requestId = extra.requestId;
    this.retryAfterSeconds = extra.retryAfterSeconds;
  }
}

export type User = {
  id: number;
  username: string;
  role: string;
  role_id?: number;
  role_name: string;
  organization_id: number;
  organization_name: string;
  status_name: string;
  status_id: number;
  /** From /auth/me: the user must change their password before anything else. */
  must_change_password?: boolean;
};

export type Org = {
  id: number;
  name: string;
  status_name: string;
  status_id: number;
};

export type ApiRecord = {
  id: number;
  name: string;
  base_path: string;
  /** Only sent to admins; plain users never see where an API points. */
  target_url?: string;
  is_public: boolean;
  is_enabled: boolean;
  always_on: boolean;
  organization_id: number;
  organization_name: string;
};

export type Window = {
  id: number;
  subject_type: string;
  subject_id: number;
  day_of_week: number;
  start_time: string;
  end_time: string;
  is_active: boolean;
};

export type Session = {
  id: number;
  user_id: number;
  username: string;
  organization_id: number;
  organization_name: string;
  user_agent: string | null;
  client_ip: string | null;
  created_at_utc: string;
  last_activity_utc: string;
  expires_at_utc: string;
  revoked_at_utc: string | null;
  status?: string;
};

export type Lookups = {
  roles: { id: number; name: string }[];
  userStatuses: { id: number; name: string }[];
  orgStatuses: { id: number; name: string }[];
};

export type ReportRow = {
  organization_id?: number;
  organization_name?: string;
  user_id?: number;
  username?: string;
  week_label?: string;
  month_label?: string;
  allowed_count: number;
  denied_count: number;
  total_count: number;
  request_bytes_total: number;
  response_bytes_total: number;
  response_header_bytes_total: number;
  total_bytes_total: number;
};

export type ReportResult = {
  range: { start: string; end: string };
  items: ReportRow[];
  totals: ReportRow;
};

/**
 * Requests whose 401/403 must not trigger the global sign-out redirect. On
 * /auth/password a 401 usually means a wrong current password, which the form
 * shows itself (it also handles SESSION_REVOKED there).
 */
const AUTH_FLOW_PATHS = new Set(["/auth/login", "/auth/logout", "/auth/password"]);

/** Detail of the window "auth:required" event fired when the session is lost. */
export type AuthRequiredDetail = { status: number; code?: string };

/**
 * Window event fired when any call answers 403 PASSWORD_CHANGE_REQUIRED: the
 * signed-in user must set a new password before using the admin API.
 */
export const PASSWORD_CHANGE_REQUIRED_EVENT = "auth:password-change-required";

async function request<T = unknown>(
  path: string,
  options: RequestInit = {}
): Promise<T> {
  const res = await fetch(`${API_BASE_URL}${path}`, {
    ...options,
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
      ...(options.headers ?? {}),
      // Required by the backend CSRF check on every state-changing request,
      // including body-less POSTs (archive, unarchive, revoke, logout).
      "X-Requested-With": "XMLHttpRequest",
    },
  });

  if (!res.ok) {
    let msg = res.status === 401 ? "Unauthorized" : res.statusText;
    let code: string | undefined;
    let requestId: string | undefined;
    try {
      const body = await res.json();
      if (typeof body?.message === "string") msg = body.message;
      if (typeof body?.code === "string") code = body.code;
      if (typeof body?.requestId === "string") requestId = body.requestId;
    } catch {}
    if (res.status === 401) code ??= "AUTH_REQUIRED";
    requestId ??= res.headers.get("x-request-id") ?? undefined;
    const retryAfterSeconds =
      res.status === 429 ? parseRetryAfter(res.headers.get("retry-after")) ?? undefined : undefined;

    if (res.status === 403 && code === "PASSWORD_CHANGE_REQUIRED" && typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(PASSWORD_CHANGE_REQUIRED_EVENT));
    }

    // The session is gone (401) or the user was archived while signed in
    // (403 USER_ARCHIVED) or their organization was (403 ORG_ARCHIVED): sign
    // out and send them to /login. A failed sign-in
    // or sign-out is reported to the caller instead.
    const sessionLost =
      res.status === 401 || (res.status === 403 && (code === "USER_ARCHIVED" || code === "ORG_ARCHIVED"));
    if (sessionLost && !AUTH_FLOW_PATHS.has(path) && typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent<AuthRequiredDetail>("auth:required", { detail: { status: res.status, code } }));
    }
    throw new RequestError(msg, res.status, code, { requestId, retryAfterSeconds });
  }

  const text = await res.text();
  if (!text) return undefined as T;
  return JSON.parse(text) as T;
}

// Auth
export async function login(username: string, password: string) {
  return request<{ ok: true }>("/auth/login", {
    method: "POST",
    body: JSON.stringify({ username, password }),
  });
}

export type IdResult = { id: number };
export type OkResult = { ok: true };

export async function getMe() {
  return request<{ user: {
    id: number;
    role: string;
    organizationId: number;
    username?: string;
    mustChangePassword?: boolean;
  } }>("/auth/me");
}

/**
 * Change the signed-in user's password. On success the backend signs out every
 * other session; this one stays valid. revokeApiTokens also revokes all of the
 * user's gateway API tokens (off by default).
 */
export async function changePassword(currentPassword: string, newPassword: string, revokeApiTokens = false) {
  return request<OkResult>("/auth/password", {
    method: "POST",
    body: JSON.stringify({ currentPassword, newPassword, revokeApiTokens }),
  });
}

export async function logout() {
  return request("/auth/logout", { method: "POST" });
}

// Orgs
export async function getOrgs() {
  return request<{ items: Org[] }>("/orgs");
}

export async function createOrg(data: { name: string }) {
  return request<IdResult>("/orgs", { method: "POST", body: JSON.stringify(data) });
}

export async function updateOrg(id: number, data: { name?: string; statusId?: number }) {
  return request<OkResult>(`/orgs/${id}`, { method: "PUT", body: JSON.stringify(data) });
}

export async function archiveOrg(id: number) {
  return request<OkResult>(`/orgs/${id}/archive`, { method: "POST" });
}

export async function unarchiveOrg(id: number) {
  return request<OkResult>(`/orgs/${id}/unarchive`, { method: "POST" });
}

// Users
export async function getUsers() {
  return request<{ items: User[] }>("/users");
}

export async function createUser(data: {
  username: string;
  password: string;
  organizationId: number;
  roleId: number;
}) {
  return request<IdResult>("/users", { method: "POST", body: JSON.stringify(data) });
}

export async function updateUser(
  id: number,
  data: {
    username?: string;
    password?: string;
    organizationId?: number;
    roleId?: number;
    statusId?: number;
  }
) {
  return request<OkResult>(`/users/${id}`, { method: "PUT", body: JSON.stringify(data) });
}

export async function archiveUser(id: number) {
  return request<OkResult>(`/users/${id}/archive`, { method: "POST" });
}

export async function unarchiveUser(id: number) {
  return request<OkResult>(`/users/${id}/unarchive`, { method: "POST" });
}

// APIs
export async function getApis() {
  return request<{ items: ApiRecord[] }>("/apis");
}

export async function createApi(data: {
  organizationId: number;
  name: string;
  basePath: string;
  targetUrl: string;
  isPublic: boolean;
  isEnabled?: boolean;
  alwaysOn?: boolean;
}) {
  return request<IdResult>("/apis", { method: "POST", body: JSON.stringify(data) });
}

export async function updateApi(
  id: number,
  data: {
    name?: string;
    basePath?: string;
    targetUrl?: string;
    isPublic?: boolean;
    isEnabled?: boolean;
    alwaysOn?: boolean;
    organizationId?: number;
  }
) {
  return request<OkResult>(`/apis/${id}`, { method: "PUT", body: JSON.stringify(data) });
}

export async function archiveApi(id: number) {
  return request<OkResult>(`/apis/${id}/archive`, { method: "POST" });
}

export async function unarchiveApi(id: number) {
  return request<OkResult>(`/apis/${id}/unarchive`, { method: "POST" });
}

// Permissions
export async function getPermissions(userId: number) {
  return request<{ items: number[] }>(`/permissions?userId=${userId}`);
}

export async function assignPermission(data: { userId: number; apiId: number }) {
  return request("/permissions/assign", { method: "POST", body: JSON.stringify(data) });
}

export async function unassignPermission(data: { userId: number; apiId: number }) {
  return request("/permissions/unassign", { method: "POST", body: JSON.stringify(data) });
}

// Windows
export async function getWindows(subjectType: "user" | "api", subjectId: number) {
  // timeZone: the zone windows are evaluated in (ACCESS_WINDOW_TZ), once the
  // backend sends it.
  return request<{ items: Window[]; timeZone?: string }>(
    `/windows?subjectType=${subjectType}&subjectId=${subjectId}`
  );
}

export async function createWindow(data: {
  subjectType: string;
  subjectId: number;
  dayOfWeek: number;
  startTime: string;
  endTime: string;
}) {
  return request<IdResult>("/windows", { method: "POST", body: JSON.stringify(data) });
}

export async function updateWindow(
  id: number,
  data: { dayOfWeek?: number; startTime?: string; endTime?: string; isActive?: boolean }
) {
  return request<OkResult>(`/windows/${id}`, { method: "PUT", body: JSON.stringify(data) });
}

export async function archiveWindow(id: number) {
  return request<OkResult>(`/windows/${id}/archive`, { method: "POST" });
}

export async function unarchiveWindow(id: number) {
  return request<OkResult>(`/windows/${id}/unarchive`, { method: "POST" });
}

// Lookups
export async function getLookups() {
  return request<Lookups>("/lookups");
}

// Reports
function buildRangeQuery(range?: { from?: string; to?: string }): string {
  if (!range) return "";
  const p = new URLSearchParams();
  if (range.from) p.set("from", range.from);
  if (range.to) p.set("to", range.to);
  const s = p.toString();
  return s ? `?${s}` : "";
}

export async function getOrgWeeklyReport(range?: { from?: string; to?: string }) {
  return request<ReportResult>(`/reports/orgs/weekly${buildRangeQuery(range)}`);
}

export async function getOrgMonthlyReport(range?: { from?: string; to?: string }) {
  return request<ReportResult>(`/reports/orgs/monthly${buildRangeQuery(range)}`);
}

export async function getUserWeeklyReport(range?: { from?: string; to?: string }) {
  return request<ReportResult>(`/reports/users/weekly${buildRangeQuery(range)}`);
}

export async function getUserMonthlyReport(range?: { from?: string; to?: string }) {
  return request<ReportResult>(`/reports/users/monthly${buildRangeQuery(range)}`);
}

// Sessions
export async function getSessions(opts?: { userId?: number; orgId?: number }) {
  const p = new URLSearchParams();
  if (opts?.userId) p.set("userId", String(opts.userId));
  if (opts?.orgId) p.set("orgId", String(opts.orgId));
  const s = p.toString();
  return request<{ items: Session[] }>(`/sessions${s ? `?${s}` : ""}`);
}

export async function revokeSession(sessionId: number) {
  return request(`/sessions/${sessionId}/revoke`, { method: "POST" });
}

// Gateway API tokens
export type GatewayTokenApi = { id: number; name: string; base_path: string };

export type GatewayToken = {
  id: number;
  name: string;
  token_prefix: string;
  user_id: number;
  username: string;
  organization_id: number;
  organization_name: string;
  created_at_utc: string;
  expires_at_utc: string;
  last_used_at_utc: string | null;
  revoked_at_utc: string | null;
  state: "active" | "expired" | "revoked";
  apis: GatewayTokenApi[];
};

export type GatewayTokenScope = GatewayTokenApi & { organization_id: number; organization_name: string };

/** The create response: `token` is the secret, returned this once only. */
export type GatewayTokenCreated = { id: number; token: string; token_prefix: string; expires_at_utc: string };

export async function getMyTokens() {
  return request<{ items: GatewayToken[]; max_ttl_days: number }>("/tokens/mine");
}

export async function getTokenScopes() {
  return request<{ items: GatewayTokenScope[] }>("/tokens/scopes");
}

export async function getAllTokens(opts?: { userId?: number; orgId?: number }) {
  const p = new URLSearchParams();
  if (opts?.userId) p.set("userId", String(opts.userId));
  if (opts?.orgId) p.set("orgId", String(opts.orgId));
  const s = p.toString();
  return request<{ items: GatewayToken[] }>(`/tokens${s ? `?${s}` : ""}`);
}

/** ttlDays: the server adds it to its own clock, so a skewed browser clock cannot push past the maximum. */
export async function createToken(data: { name: string; apiIds: number[]; ttlDays: number }) {
  return request<GatewayTokenCreated>("/tokens", { method: "POST", body: JSON.stringify(data) });
}

export async function revokeToken(tokenId: number) {
  return request<OkResult>(`/tokens/${tokenId}/revoke`, { method: "POST" });
}

// Audit log
export type AuditItem = {
  id: number;
  created_at_utc: string;
  organization_id: number | null;
  organization_name: string | null;
  user_id: number | null;
  username: string | null;
  action: string;
  entity: string;
  target_id: number | null;
  metadata: Record<string, unknown>;
  changes: Record<string, { before: unknown; after: unknown }> | null;
};

export type AuditQuery = {
  orgId?: number;
  userId?: number;
  action?: string;
  entity?: string;
  targetId?: number;
  /** ISO 8601 UTC with Z, inclusive. */
  from?: string;
  /** ISO 8601 UTC with Z, exclusive. */
  to?: string;
  cursor?: string;
  limit?: number;
};

export async function getAuditLogs(q: AuditQuery = {}) {
  const p = new URLSearchParams();
  if (q.orgId) p.set("orgId", String(q.orgId));
  if (q.userId) p.set("userId", String(q.userId));
  if (q.action) p.set("action", q.action);
  if (q.entity) p.set("entity", q.entity);
  if (q.targetId) p.set("targetId", String(q.targetId));
  if (q.from) p.set("from", q.from);
  if (q.to) p.set("to", q.to);
  if (q.cursor) p.set("cursor", q.cursor);
  if (q.limit) p.set("limit", String(q.limit));
  const s = p.toString();
  return request<{ items: AuditItem[]; next_cursor: string | null }>(`/audit-logs${s ? `?${s}` : ""}`);
}

export async function getAuditActions() {
  return request<{ items: string[] }>("/audit-logs/actions");
}
