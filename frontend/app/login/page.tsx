"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { getMe, login } from "@/lib/api";
import { safeReturnPath } from "@/lib/returnTo";
import { Button, Card, CardContent, Input, Label, PasswordInput } from "@/components/ui";
import { KeyRound } from "lucide-react";
import ThemeToggle from "@/components/ThemeToggle";

function LoginForm() {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const errorRef = useRef<HTMLParagraphElement>(null);
  const router = useRouter();
  const searchParams = useSearchParams();

  useEffect(() => {
    let cancelled = false;
    getMe()
      .then(() => {
        if (!cancelled) {
          router.replace(safeReturnPath(searchParams.get("returnTo")));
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
    setError("");
    setLoading(true);
    try {
      await login(username, password);
      const returnTo = searchParams.get("returnTo");
      router.push(safeReturnPath(returnTo));
      router.refresh();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Login failed");
    } finally {
      setLoading(false);
    }
  };

  return (
    <main className="relative flex min-h-screen items-center justify-center bg-background p-4">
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
                  aria-describedby={error ? "login-error" : undefined}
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
                  aria-describedby={error ? "login-error" : undefined}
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
              <Button type="submit" className="w-full" disabled={loading}>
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
    <Suspense fallback={<div className="flex min-h-screen items-center justify-center bg-background p-4" />}>
      <LoginForm />
    </Suspense>
  );
}
