// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
"use client";

import React, { createContext, useCallback, useContext, useEffect, useState } from "react";
import { getMe, logout, PASSWORD_CHANGE_REQUIRED_EVENT, type AuthRequiredDetail, type User } from "@/lib/api";
import { changePasswordRedirectPath, loginRedirectPath } from "@/lib/returnTo";
import { normalizeUser } from "@/lib/normalizeUser";
import { useRouter } from "next/navigation";

interface AuthContextValue {
  user: User | null;
  loading: boolean;
  refresh: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue>({
  user: null,
  loading: true,
  refresh: async () => {},
});

async function fetchUser(): Promise<User | null> {
  try {
    const data = await getMe();
    return normalizeUser(data.user);
  } catch {
    return null;
  }
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const router = useRouter();

  // Initial load: state is set only in the promise callback
  // (react-hooks/set-state-in-effect).
  useEffect(() => {
    let active = true;
    fetchUser().then((current) => {
      if (!active) return;
      setUser(current);
      setLoading(false);
    });
    return () => {
      active = false;
    };
  }, []);

  // For event handlers that need the user re-read (e.g. after a role change).
  const refresh = useCallback(async () => {
    setUser(await fetchUser());
    setLoading(false);
  }, []);

  useEffect(() => {
    // Pages load several requests at once; handle only the first failure of
    // a burst. /login is outside this provider, so it unmounts after redirecting.
    let signingOut = false;
    const handler = async (event: Event) => {
      if (signingOut) return;
      signingOut = true;
      const detail = (event as CustomEvent<AuthRequiredDetail | undefined>).detail;
      // Only a 403 USER_ARCHIVED or ORG_ARCHIVED leaves a live cookie behind, so only then
      // sign out. On a 401 the session is already gone and the backend has
      // cleared the cookie; calling logout() then could revoke a NEW session
      // that another tab created in the meantime.
      if (detail?.status === 403 && (detail.code === "USER_ARCHIVED" || detail.code === "ORG_ARCHIVED")) {
        await logout().catch(() => undefined);
      }
      setUser(null);
      const target = loginRedirectPath(`${window.location.pathname}${window.location.search}`);
      if (target) router.replace(target);
    };
    window.addEventListener("auth:required", handler);
    return () => window.removeEventListener("auth:required", handler);
  }, [router]);

  // Any call answered 403 PASSWORD_CHANGE_REQUIRED (e.g. the flag was set
  // while signed in): go to the change page, then come back here.
  useEffect(() => {
    let redirecting = false;
    const handler = () => {
      if (redirecting) return;
      redirecting = true;
      const target = changePasswordRedirectPath(`${window.location.pathname}${window.location.search}`);
      if (target) router.replace(target);
    };
    window.addEventListener(PASSWORD_CHANGE_REQUIRED_EVENT, handler);
    return () => window.removeEventListener(PASSWORD_CHANGE_REQUIRED_EVENT, handler);
  }, [router]);

  return (
    <AuthContext.Provider value={{ user, loading, refresh }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  return useContext(AuthContext);
}
