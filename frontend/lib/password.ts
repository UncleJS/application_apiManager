// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
/**
 * Client-side password rules, kept in step with the backend
 * (backend/src/auth.ts and POST /auth/password in backend/src/routes/auth.ts).
 * The server checks again; these only give faster, field-level feedback.
 */

/** Minimum length (characters) of a password set through the API. */
export const MIN_PASSWORD_LENGTH = 12;
/** bcrypt reads at most 72 bytes of UTF-8, so a new password may not be longer. */
export const MAX_PASSWORD_BYTES = 72;
/** Longest current password the backend accepts for checking (older accounts). */
export const MAX_VERIFY_PASSWORD_LENGTH = 1024;

const encoder = new TextEncoder();

/** UTF-8 byte length, the unit of the 72-byte limit. */
export function passwordByteLength(password: string): number {
  return encoder.encode(password).length;
}

/** Hint shown under the new password field. */
export const NEW_PASSWORD_HINT = `At least ${MIN_PASSWORD_LENGTH} characters and at most ${MAX_PASSWORD_BYTES} bytes (accented letters and emoji take 2 to 4 bytes each).`;

/** Error for a new password, or null when it meets the rules. */
export function newPasswordError(password: string): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) {
    return `The new password must be at least ${MIN_PASSWORD_LENGTH} characters.`;
  }
  const bytes = passwordByteLength(password);
  if (bytes > MAX_PASSWORD_BYTES) {
    return `The new password must be at most ${MAX_PASSWORD_BYTES} bytes; it is ${bytes} bytes.`;
  }
  return null;
}

export type PasswordField = "current" | "next" | "confirm";
export type PasswordChangeInput = { current: string; next: string; confirm: string };
export type FieldErrors = Partial<Record<PasswordField, string>>;

/**
 * Check a password change form. Returns one message per field in error; an
 * empty object means it can be sent.
 */
export function validatePasswordChange({ current, next, confirm }: PasswordChangeInput): FieldErrors {
  const errors: FieldErrors = {};
  if (current.length === 0) {
    errors.current = "Enter your current password.";
  } else if (current.length > MAX_VERIFY_PASSWORD_LENGTH) {
    errors.current = `The current password can be at most ${MAX_VERIFY_PASSWORD_LENGTH} characters.`;
  }
  const nextError = newPasswordError(next);
  if (nextError) {
    errors.next = nextError;
  } else if (current.length > 0 && next === current) {
    errors.next = "The new password must differ from the current one.";
  }
  if (confirm.length === 0) {
    errors.confirm = "Repeat the new password.";
  } else if (confirm !== next) {
    errors.confirm = "The passwords do not match.";
  }
  return errors;
}

/** First field in form order that has an error, for moving focus. */
export function firstErrorField(errors: FieldErrors): PasswordField | null {
  for (const field of ["current", "next", "confirm"] as const) {
    if (errors[field]) return field;
  }
  return null;
}

/** Text for a rate limit: "Too many attempts, try again in N s". */
export function retryMessage(seconds: number): string {
  return `Too many attempts, try again in ${Math.max(1, Math.ceil(seconds))} s.`;
}

/**
 * Seconds from a Retry-After header: delta-seconds or an HTTP date. Null when
 * missing or unparsable.
 */
export function parseRetryAfter(value: string | null | undefined, nowMs: number = Date.now()): number | null {
  if (value == null) return null;
  const text = value.trim();
  if (/^\d+$/.test(text)) return Number(text);
  const at = Date.parse(text);
  if (Number.isNaN(at)) return null;
  return Math.max(0, Math.ceil((at - nowMs) / 1000));
}
