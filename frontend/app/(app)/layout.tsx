// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { AuthProvider, useAuth } from "@/lib/auth-context";
import { changePasswordRedirectPath, loginRedirectPath } from "@/lib/returnTo";
import Sidebar from "@/components/Sidebar";

function AppShell({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  const router = useRouter();

  useEffect(() => {
    if (!loading && !user) {
      // replace, not push: Back must not land on a page that redirects again.
      // The auth:required handler computes the same target, so the two agree.
      const target = loginRedirectPath(`${window.location.pathname}${window.location.search}`);
      if (target) router.replace(target);
    } else if (!loading && user?.must_change_password) {
      // Every admin route answers 403 until the password is changed.
      const target = changePasswordRedirectPath(`${window.location.pathname}${window.location.search}`);
      if (target) router.replace(target);
    }
  }, [user, loading, router]);

  if (loading) {
    return (
      <div className="flex h-[calc(100vh-var(--footer-h))] items-center justify-center bg-background">
        <span className="text-foreground/70 text-sm animate-pulse">Loading…</span>
      </div>
    );
  }

  // Render no page (and so start no admin requests) while redirecting.
  if (!user || user.must_change_password) return null;

  return (
    <div className="flex h-[calc(100vh-var(--footer-h))] overflow-hidden bg-background">
      <a href="#main" className="skip-link visually-hidden">Skip to main content</a>
      <Sidebar user={user} />
      <main id="main" tabIndex={-1} className="flex-1 overflow-y-auto p-6 focus:outline-none">{children}</main>
    </div>
  );
}

export default function AuthenticatedLayout({ children }: { children: React.ReactNode }) {
  return (
    <AuthProvider>
      <AppShell>{children}</AppShell>
    </AuthProvider>
  );
}
