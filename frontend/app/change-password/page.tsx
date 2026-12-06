// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
"use client";

import { Suspense, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { KeyRound, LogOut } from "lucide-react";
import { getMe, logout, RequestError } from "@/lib/api";
import { afterPasswordChangePath, loginPathWithReason, loginRedirectPath } from "@/lib/returnTo";
import { getErrorMessage } from "@/lib/page-utils";
import { Button, Card, CardContent } from "@/components/ui";
import ChangePasswordForm, { type SignedOutReason } from "@/components/ChangePasswordForm";
import ErrorBanner from "@/components/ErrorBanner";
import ThemeToggle from "@/components/ThemeToggle";

type Account = { username: string; forced: boolean };

/** /login query reason shown after the session ended on this page. */
const LOGIN_REASON: Record<SignedOutReason, string> = {
  revoked: "session-revoked",
  expired: "session-expired",
  archived: "account-archived",
  "org-archived": "organization-archived",
};

/** The account can no longer use its session: sign out to clear the cookie. */
const ARCHIVED_CODES = new Set(["USER_ARCHIVED", "ORG_ARCHIVED"]);

const currentPath = () => `${window.location.pathname}${window.location.search}`;

function ChangePasswordPage() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const returnTo = afterPasswordChangePath(searchParams.get("returnTo"));
  const [account, setAccount] = useState<Account | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    getMe().then(
      (data) => {
        if (!active) return;
        setAccount({ username: data.user.username ?? "", forced: data.user.mustChangePassword === true });
      },
      async (error: unknown) => {
        if (!active) return;
        if (error instanceof RequestError && error.status === 401) {
          router.replace(loginRedirectPath(currentPath()) ?? "/login");
          return;
        }
        if (error instanceof RequestError && error.status === 403 && ARCHIVED_CODES.has(error.code ?? "")) {
          await logout().catch(() => undefined);
          const reason = error.code === "ORG_ARCHIVED" ? "org-archived" : "archived";
          router.replace(`/login?reason=${LOGIN_REASON[reason]}`);
          return;
        }
        setLoadError(error);
      }
    );
    return () => {
      active = false;
    };
  }, [router, attempt]);

  const handleChanged = async () => {
    // Re-read /auth/me: the flag must be gone before the admin pages load.
    const data = await getMe();
    if (data.user.mustChangePassword) {
      throw new Error("The password change was not applied. Try again.");
    }
    router.replace(returnTo);
  };

  const handleSignedOut = (reason: SignedOutReason) => {
    if (reason === "archived" || reason === "org-archived") {
      void logout().catch(() => undefined);
      router.replace(`/login?reason=${LOGIN_REASON[reason]}`);
      return;
    }
    // Come back to where the user was heading; a forced account is sent
    // through this page again after signing in.
    router.replace(loginPathWithReason(returnTo, LOGIN_REASON[reason]));
  };

  const handleSignOut = async () => {
    try {
      await logout();
    } finally {
      router.replace("/login");
    }
  };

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
          <h1 className="text-2xl font-bold tracking-tight">Change password</h1>
          {account ? (
            <p className="text-sm text-foreground/70">
              {account.forced
                ? "Set a new password before you continue. Your other sessions will be signed out."
                : "Your other sessions will be signed out."}
            </p>
          ) : null}
        </div>

        {loadError ? (
          <ErrorBanner
            message={getErrorMessage(loadError, "Could not load your account")}
            onRetry={() => {
              setLoadError(null);
              setAttempt((n) => n + 1);
            }}
          />
        ) : null}

        {account ? (
          <Card>
            <CardContent className="pt-6 space-y-4">
              {account.username ? (
                <p className="text-sm text-foreground/70">
                  Signed in as <span className="font-medium text-foreground">{account.username}</span>
                </p>
              ) : null}
              <ChangePasswordForm
                username={account.username}
                onChanged={handleChanged}
                onSignedOut={handleSignedOut}
              />
              {account.forced ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="w-full gap-2 text-foreground/70"
                  onClick={handleSignOut}
                >
                  <LogOut className="h-4 w-4" aria-hidden="true" />
                  Sign out
                </Button>
              ) : (
                <Link
                  href={returnTo}
                  className="block text-center text-sm text-foreground/70 underline-offset-4 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-md"
                >
                  Cancel
                </Link>
              )}
            </CardContent>
          </Card>
        ) : loadError ? null : (
          <p className="text-center text-sm text-foreground/70 animate-pulse">Loading…</p>
        )}
      </div>
    </main>
  );
}

export default function Page() {
  return (
    <Suspense fallback={<div className="flex flex-1 items-center justify-center bg-background p-4" />}>
      <ChangePasswordPage />
    </Suspense>
  );
}
