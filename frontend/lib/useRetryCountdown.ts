// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
"use client";

import { useCallback, useEffect, useState } from "react";

/**
 * Countdown for a 429 Retry-After. `start(seconds)` from an event handler;
 * `remaining` is the whole seconds left (0 when not limited). State is only
 * set from the handler and the interval callback.
 */
export function useRetryCountdown() {
  const [until, setUntil] = useState<number | null>(null);
  const [now, setNow] = useState(0);
  // The seconds announced once when the limit started.
  const [initial, setInitial] = useState(0);

  useEffect(() => {
    if (until === null) return;
    const id = window.setInterval(() => {
      const t = Date.now();
      setNow(t);
      if (t >= until) setUntil(null);
    }, 1000);
    return () => window.clearInterval(id);
  }, [until]);

  const start = useCallback((seconds: number) => {
    const t = Date.now();
    const whole = Math.max(1, Math.ceil(seconds));
    setNow(t);
    setInitial(whole);
    setUntil(t + whole * 1000);
  }, []);

  const remaining = until === null ? 0 : Math.max(0, Math.ceil((until - now) / 1000));
  return { remaining, initial, start };
}
