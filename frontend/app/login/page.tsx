// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { getMe, login, RequestError } from "@/lib/api";
import { forcedChangePath, safeReturnPath } from "@/lib/returnTo";
import { getErrorMessage } from "@/lib/page-utils";
import { useRetryCountdown } from "@/lib/useRetryCountdown";
import { Button, Card, CardContent, Input, Label, PasswordInput } from "@/components/ui";
import { KeyRound } from "lucide-react";
import ThemeToggle from "@/components/ThemeToggle";
import RetryNotice from "@/components/RetryNotice";

/** Messages for /login?reason=..., set by pages that end the session. */
const REASON_MESSAGES: Record<string, string> = {
  "session-revoked": "You were signed out after too many wrong current passwords. Sign in again.",
  "session-expired": "Your session ended. Sign in again.",
  "account-archived": "Your account is archived. Contact an administrator.",
  "organization-archived": "Your organization is archived. Contact an administrator.",
};

/**
 * Where to go once signed in: the change-password page while the account
 * must set a new password, otherwise the safe returnTo.
 */
function signedInTarget(returnTo: string | null, mustChangePassword: boolean | undefined): string {
  return mustChangePassword ? forcedChangePath(returnTo) : safeReturnPath(returnTo);
}

function LoginForm() {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const errorRef = useRef<HTMLParagraphElement>(null);
  const router = useRouter();
  const searchParams = useSearchParams();
  const retry = useRetryCountdown();
  const reason = REASON_MESSAGES[searchParams.get("reason") ?? ""] ?? null;

  useEffect(() => {
    let cancelled = false;
    getMe()
      .then((data) => {
        if (!cancelled) {
          router.replace(signedInTarget(searchParams.get("returnTo"), data.user.mustChangePassword));
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [router, searchParams]);

  // Move focus to the error after a failed sign-in so it is announced and
  // the user is next to the fields to fix.
  useEffect(() => {
    if (error) errorRef.current?.focus();
  }, [error]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (retry.remaining > 0) return;
    setError("");
    setLoading(true);
    try {
      await login(username, password);
      // The bootstrap admin (and any reset account) must set a new password
      // first; go straight there instead of bouncing off an admin page.
      const me = await getMe().catch(() => null);
      router.push(signedInTarget(searchParams.get("returnTo"), me?.user.mustChangePassword));
      router.refresh();
    } catch (err: unknown) {
      if (err instanceof RequestError && err.status === 429) {
        retry.start(err.retryAfterSeconds ?? 60);
      } else {
        setError(getErrorMessage(err, "Login failed"));
      }
    } finally {
      setLoading(false);
    }
  };

  const limited = retry.remaining > 0;
  const describedBy = error ? "login-error" : limited ? "login-retry" : undefined;

  return (
    <main className="relative flex flex-1 items-center justify-center bg-background p-4">
      <div className="absolute right-4 top-4">
        <ThemeToggle />
      </div>
      <div className="w-full max-w-sm space-y-6">
        <div className="text-center space-y-2">
          <div className="flex justify-center">
            <div className="rounded-full bg-primary/10 p-3 border border-primary/30">
              <KeyRound className="h-6 w-6 text-primary" aria-hidden="true" />
            </div>
          </div>
          <h1 className="text-2xl font-bold tracking-tight">API Manager</h1>
          <p className="text-sm text-foreground/70">Sign in to your account</p>
        </div>

        {reason ? (
          <p
            role="status"
            className="rounded-md border border-border bg-card px-3 py-2 text-center text-sm text-foreground"
          >
            {reason}
          </p>
        ) : null}

        <Card>
          <CardContent className="pt-6">
            <form method="post" onSubmit={handleSubmit} className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="username">Username</Label>
                <Input
                  id="username"
                  name="username"
                  type="text"
                  autoComplete="username"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  required
                  aria-invalid={error ? true : undefined}
                  aria-describedby={describedBy}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="password">Password</Label>
                <PasswordInput
                  id="password"
                  name="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                  aria-invalid={error ? true : undefined}
                  aria-describedby={describedBy}
                />
              </div>
              {error && (
                <p
                  id="login-error"
                  ref={errorRef}
                  role="alert"
                  tabIndex={-1}
                  className="text-sm text-destructive bg-destructive/10 border border-destructive/20 rounded-md px-3 py-2 focus:outline-none"
                >
                  {error}
                </p>
              )}
              <RetryNotice id="login-retry" remaining={retry.remaining} initial={retry.initial} />
              <Button type="submit" className="w-full" disabled={loading || limited}>
                {loading ? "Signing in…" : "Sign in"}
              </Button>
            </form>
          </CardContent>
        </Card>
      </div>
    </main>
  );
}

export default function LoginPage() {
  return (
    <Suspense fallback={<div className="flex flex-1 items-center justify-center bg-background p-4" />}>
      <LoginForm />
    </Suspense>
  );
}
