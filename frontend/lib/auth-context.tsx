"use client";

import React, { createContext, useCallback, useContext, useEffect, useState } from "react";
import { getMe, logout, type User } from "@/lib/api";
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
    const handler = () => {
      if (signingOut) return;
      signingOut = true;
      // Clear the session cookie too: a 403 USER_ARCHIVED leaves it in place.
      logout().catch(() => undefined);
      setUser(null);
      const path = `${window.location.pathname}${window.location.search}`;
      if (path.startsWith("/login")) {
        router.replace("/login");
        return;
      }
      router.replace(`/login?returnTo=${encodeURIComponent(path)}`);
    };
    window.addEventListener("auth:required", handler);
    return () => window.removeEventListener("auth:required", handler);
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
