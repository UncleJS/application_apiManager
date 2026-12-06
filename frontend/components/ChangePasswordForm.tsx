// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
"use client";

import { useEffect, useId, useState } from "react";
import { changePassword } from "@/lib/api";
import {
  firstErrorField,
  NEW_PASSWORD_HINT,
  validatePasswordChange,
  type FieldErrors,
  type PasswordField,
} from "@/lib/password";
import { classifyPasswordChangeError } from "@/lib/passwordChange";
import { withReference } from "@/lib/page-utils";
import { useRetryCountdown } from "@/lib/useRetryCountdown";
import { Button, FormError, Label, PasswordInput } from "@/components/ui";
import RetryNotice from "@/components/RetryNotice";

export type SignedOutReason = "revoked" | "expired" | "archived" | "org-archived";

/** Shown when the change went through but continuing (re-reading the account) failed. */
const CHANGED_BUT_STUCK = "Your password was changed, but the page could not continue.";

const FIELDS: { field: PasswordField; label: string; autoComplete: string }[] = [
  { field: "current", label: "Current password", autoComplete: "current-password" },
  { field: "next", label: "New password", autoComplete: "new-password" },
  { field: "confirm", label: "Confirm new password", autoComplete: "new-password" },
];

/**
 * Change the signed-in user's password: current, new and confirm, checked on
 * the client with the backend's limits, with server errors shown next to the
 * field they belong to. Used for the forced first-login change and for a
 * voluntary change.
 */
export default function ChangePasswordForm({
  username,
  onChanged,
  onSignedOut,
}: {
  /** For password managers: the account the new password belongs to. */
  username: string;
  /** Called after the backend accepted the new password. */
  onChanged: () => Promise<void> | void;
  /** The session ended (too many wrong current passwords, expired, archived). */
  onSignedOut: (reason: SignedOutReason) => void;
}) {
  const baseId = useId();
  const ids = (field: string) => `${baseId}-${field}`;
  const [values, setValues] = useState<Record<PasswordField, string>>({ current: "", next: "", confirm: "" });
  const [errors, setErrors] = useState<FieldErrors>({});
  // Opt-in, unchecked by default: a routine change keeps the user's API clients working.
  const [revokeApiTokens, setRevokeApiTokens] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // The backend accepted the new password: the old one no longer works, so
  // the form never submits again; only continuing can be retried.
  const [changed, setChanged] = useState(false);
  // Field to focus after the errors render (so aria-invalid is already set).
  const [focusRequest, setFocusRequest] = useState<{ field: PasswordField; seq: number } | null>(null);
  const retry = useRetryCountdown();

  useEffect(() => {
    if (focusRequest) document.getElementById(`${baseId}-${focusRequest.field}`)?.focus();
  }, [focusRequest, baseId]);

  const requestFocus = (field: PasswordField) => setFocusRequest((current) => ({ field, seq: (current?.seq ?? 0) + 1 }));

  const showFieldErrors = (next: FieldErrors) => {
    setErrors(next);
    const field = firstErrorField(next);
    if (field) requestFocus(field);
  };

  const continueAfterChange = async () => {
    setFormError(null);
    setSaving(true);
    try {
      await onChanged();
      // On success the page navigates away; the button stays disabled meanwhile.
    } catch (error) {
      setFormError(withReference(CHANGED_BUT_STUCK, error));
      setSaving(false);
    }
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (changed) {
      await continueAfterChange();
      return;
    }
    if (saving || retry.remaining > 0) return;
    setFormError(null);
    const invalid = validatePasswordChange(values);
    if (firstErrorField(invalid)) {
      showFieldErrors(invalid);
      return;
    }
    setErrors({});
    setSaving(true);
    try {
      await changePassword(values.current, values.next, revokeApiTokens);
    } catch (error) {
      const outcome = classifyPasswordChangeError(error);
      switch (outcome.kind) {
        case "signed-out":
          onSignedOut(outcome.reason);
          return;
        case "field":
          showFieldErrors({ [outcome.field]: outcome.message });
          break;
        case "rate-limited":
          retry.start(outcome.seconds);
          // The disabled button loses focus; put it back in the form.
          requestFocus("current");
          break;
        case "form":
          setFormError(outcome.message);
          requestFocus("current");
          break;
      }
      setSaving(false);
      return;
    }
    setChanged(true);
    await continueAfterChange();
  };

  const formErrorId = ids("form-error");
  const retryId = ids("retry");

  return (
    <form method="post" onSubmit={handleSubmit} noValidate className="space-y-4">
      {/* Lets password managers save the new password for the right account. */}
      <input type="text" name="username" autoComplete="username" value={username} readOnly hidden />
      {FIELDS.map(({ field, label, autoComplete }) => {
        const fieldId = ids(field);
        const errorId = `${fieldId}-error`;
        const hintId = field === "next" ? `${fieldId}-hint` : undefined;
        const error = errors[field];
        const describedBy = [hintId, error ? errorId : undefined].filter(Boolean).join(" ") || undefined;
        return (
          <div key={field} className="space-y-1.5">
            <Label htmlFor={fieldId}>{label}</Label>
            <PasswordInput
              id={fieldId}
              name={field === "current" ? "current-password" : field === "next" ? "new-password" : "confirm-password"}
              autoComplete={autoComplete}
              value={values[field]}
              onChange={(event) => {
                const value = event.target.value;
                setValues((current) => ({ ...current, [field]: value }));
                // Clear this field's error as soon as it is edited.
                if (error) setErrors((current) => ({ ...current, [field]: undefined }));
              }}
              required
              readOnly={changed}
              aria-invalid={error ? true : undefined}
              aria-describedby={describedBy}
            />
            {hintId ? (
              <p id={hintId} className="text-xs text-foreground/70">
                {NEW_PASSWORD_HINT}
              </p>
            ) : null}
            {error ? (
              // role="alert": announced even when focus is already on the field.
              <p id={errorId} role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}
          </div>
        );
      })}
      <div className="space-y-1">
        <div className="flex items-start gap-2">
          <input
            id={ids("revoke-api-tokens")}
            name="revoke-api-tokens"
            type="checkbox"
            checked={revokeApiTokens}
            onChange={(event) => setRevokeApiTokens(event.target.checked)}
            disabled={changed}
            className="mt-1 accent-primary"
            aria-describedby={ids("revoke-api-tokens-hint")}
          />
          <label htmlFor={ids("revoke-api-tokens")} className="cursor-pointer text-sm">
            Also revoke my API tokens
          </label>
        </div>
        <p id={ids("revoke-api-tokens-hint")} className="text-xs text-foreground/70">
          Do this if you think someone else used your account: clients using your gateway API tokens stop working.
        </p>
      </div>
      <RetryNotice id={retryId} remaining={retry.remaining} initial={retry.initial} />
      <FormError id={formErrorId} message={formError} />
      <Button type="submit" className="w-full" disabled={saving || retry.remaining > 0}>
        {changed ? (saving ? "Continuing…" : "Continue") : saving ? "Changing password…" : "Change password"}
      </Button>
    </form>
  );
}
