// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
"use client";

import { useSyncExternalStore } from "react";
import { Moon, Sun } from "lucide-react";
import { DEFAULT_THEME, applyTheme, readTheme, subscribeTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";

/**
 * Header/nav theme switch. A toggle button with a fixed name ("Dark theme")
 * whose aria-pressed state says whether dark is on.
 */
export default function ThemeToggle({ className, showLabel = true }: { className?: string; showLabel?: boolean }) {
  const theme = useSyncExternalStore(subscribeTheme, readTheme, () => DEFAULT_THEME);
  const dark = theme === "dark";

  return (
    <button
      type="button"
      aria-pressed={dark}
      title={dark ? "Dark theme is on" : "Dark theme is off"}
      onClick={() => applyTheme(dark ? "light" : "dark")}
      className={cn(
        "inline-flex items-center gap-2 rounded-md px-2 py-1 text-xs text-foreground/70 transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        className,
      )}
    >
      {dark ? <Moon className="h-4 w-4" aria-hidden="true" /> : <Sun className="h-4 w-4" aria-hidden="true" />}
      <span className={showLabel ? undefined : "visually-hidden"}>Dark theme</span>
    </button>
  );
}
