// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { logout, type User } from "@/lib/api";
import { cn, normalizeRole } from "@/lib/utils";
import {
  Building2,
  Users,
  Globe,
  BarChart3,
  MonitorDot,
  LogOut,
  KeyRound,
  KeySquare,
  ScrollText,
} from "lucide-react";
import { changePasswordRedirectPath, CHANGE_PASSWORD_PATH } from "@/lib/returnTo";
import { Button } from "@/components/ui";
import ThemeToggle from "@/components/ThemeToggle";

interface Props {
  user: User;
}

const NAV_ITEMS = [
  { href: "/orgs", label: "Organizations", icon: Building2, roles: ["global_admin"] },
  { href: "/users", label: "Users", icon: Users, roles: ["global_admin", "org_admin"] },
  { href: "/apis", label: "APIs", icon: Globe, roles: ["global_admin", "org_admin", "user"] },
  { href: "/reports", label: "Reports", icon: BarChart3, roles: ["global_admin", "org_admin", "user"] },
  { href: "/sessions", label: "Sessions", icon: MonitorDot, roles: ["global_admin", "org_admin"] },
  { href: "/tokens", label: "API tokens", icon: KeySquare, roles: ["global_admin", "org_admin", "user"] },
  { href: "/audit-log", label: "Audit log", icon: ScrollText, roles: ["global_admin", "org_admin"] },
];

export default function Sidebar({ user }: Props) {
  const pathname = usePathname();
  const router = useRouter();

  const role = normalizeRole(user.role ?? user.role_name ?? "");

  const handleLogout = async () => {
    try {
      await logout();
    } finally {
      router.push("/login");
      router.refresh();
    }
  };

  return (
    <aside className="flex h-full w-56 flex-col border-r border-border bg-card">
      {/* Brand */}
      <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-4">
        <span className="text-base font-bold text-primary tracking-tight">API Manager</span>
        <ThemeToggle className="h-8 w-8 justify-center px-0" showLabel={false} />
      </div>

      {/* Nav */}
      <nav aria-label="Primary" className="flex-1 overflow-y-auto p-3 space-y-1">
        {NAV_ITEMS.filter((item) => item.roles.includes(role)).map((item) => {
          const active = pathname.startsWith(item.href);
          return (
            <Link
              key={item.href}
              href={item.href}
              aria-current={active ? "page" : undefined}
              className={cn(
                "flex items-center gap-3 rounded-md px-3 py-2 text-sm transition-colors",
                active
                  ? "bg-primary/10 text-primary font-medium"
                  : "text-foreground/70 hover:bg-accent hover:text-foreground"
              )}
            >
              <item.icon className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
              {item.label}
            </Link>
          );
        })}
      </nav>

      {/* User + Logout */}
      <div className="border-t border-border p-3 space-y-2">
        <div className="px-3 py-1">
          <p className="text-xs text-foreground/70 truncate">{user.username}</p>
          <p className="text-xs text-primary capitalize">{role.replace(/_/g, " ")}</p>
        </div>
        <Link
          href={changePasswordRedirectPath(pathname) ?? CHANGE_PASSWORD_PATH}
          className="flex h-7 w-full items-center gap-2 rounded-md px-3 text-xs font-medium text-foreground/70 transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <KeyRound className="h-4 w-4" aria-hidden="true" />
          Change password
        </Link>
        <Button
          variant="ghost"
          size="sm"
          className="w-full justify-start gap-2 text-foreground/70 hover:text-destructive"
          onClick={handleLogout}
        >
          <LogOut className="h-4 w-4" aria-hidden="true" />
          Sign out
        </Button>
      </div>
    </aside>
  );
}
