// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
"use client";

import { retryMessage } from "@/lib/password";

/**
 * "Too many attempts, try again in N s" for a 429. The visible countdown
 * ticks every second; screen readers hear the message once, when it appears,
 * instead of every tick.
 */
export default function RetryNotice({ id, remaining, initial }: { id: string; remaining: number; initial: number }) {
  if (remaining <= 0) return null;
  return (
    <div
      id={id}
      className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
    >
      <p aria-hidden="true">{retryMessage(remaining)}</p>
      <p role="alert" className="visually-hidden">{retryMessage(initial)}</p>
    </div>
  );
}
