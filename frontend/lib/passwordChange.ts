// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { RequestError } from "@/lib/api";
import { withReference } from "@/lib/page-utils";
import type { PasswordField } from "@/lib/password";

/** What the change-password form does with a failed POST /auth/password. */
export type PasswordChangeOutcome =
  | { kind: "field"; field: PasswordField; message: string }
  | { kind: "signed-out"; reason: "revoked" | "expired" | "archived" | "org-archived" }
  | { kind: "rate-limited"; seconds: number }
  | { kind: "form"; message: string };

/** Retry-After fallback when a 429 comes without one. */
const DEFAULT_RETRY_SECONDS = 60;

/**
 * Map an error from POST /auth/password (backend/src/routes/auth.ts) to where
 * the form shows it. A request id, when sent, is kept as "Reference: <id>".
 */
export function classifyPasswordChangeError(error: unknown): PasswordChangeOutcome {
  if (!(error instanceof RequestError)) {
    return { kind: "form", message: "Could not change the password. Check your connection and try again." };
  }
  const { status, code } = error;
  if (status === 401 && code === "SESSION_REVOKED") return { kind: "signed-out", reason: "revoked" };
  if (status === 401 && code === "INVALID_CREDENTIALS") {
    return { kind: "field", field: "current", message: withReference("The current password is incorrect.", error) };
  }
  if (status === 401) return { kind: "signed-out", reason: "expired" };
  if (status === 403 && code === "USER_ARCHIVED") return { kind: "signed-out", reason: "archived" };
  if (status === 403 && code === "ORG_ARCHIVED") return { kind: "signed-out", reason: "org-archived" };
  if (status === 429) {
    return { kind: "rate-limited", seconds: error.retryAfterSeconds ?? DEFAULT_RETRY_SECONDS };
  }
  if (status === 400 && code === "PASSWORD_UNCHANGED") {
    return { kind: "field", field: "next", message: withReference("The new password must differ from the current one.", error) };
  }
  if (status === 400 && code === "PASSWORD_TOO_LONG") {
    return { kind: "field", field: "next", message: withReference(error.message, error) };
  }
  if (status === 400 || status === 422) {
    // Schema validation: the client checks should have caught it.
    return { kind: "field", field: "next", message: withReference("The new password does not meet the requirements.", error) };
  }
  return { kind: "form", message: withReference(error.message || "Could not change the password.", error) };
}
