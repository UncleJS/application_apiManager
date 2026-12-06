// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
"use client";

import { useCallback, useEffect, useRef, useState } from "react";

type State<T> = {
  /** The fetcher the current data/error came from. */
  source: unknown;
  data: T | undefined;
  error: unknown;
  /** A reload() started from an event handler is in flight. */
  reloading: boolean;
};

/**
 * Load data for a component and reload it on demand.
 *
 * `fetcher` must be memoised (useCallback); a new fetcher identity means "load
 * again". State is only set from promise callbacks, never synchronously in the
 * effect body, and `loading` is derived from whether the data belongs to the
 * current fetcher (react-hooks/set-state-in-effect). Only the most recently
 * started request may write its result, so overlapping loads never show stale
 * data.
 */
export function useAsyncData<T>(fetcher: () => Promise<T>) {
  const [state, setState] = useState<State<T>>({
    source: null,
    data: undefined,
    error: null,
    reloading: false,
  });
  const seqRef = useRef(0);

  useEffect(() => {
    let active = true;
    const seq = ++seqRef.current;
    fetcher().then(
      (data) => {
        if (active && seq === seqRef.current) setState({ source: fetcher, data, error: null, reloading: false });
      },
      (error: unknown) => {
        if (active && seq === seqRef.current) setState((s) => ({ ...s, source: fetcher, error, reloading: false }));
      }
    );
    return () => {
      // Drop this request when the fetcher changes or on unmount.
      active = false;
    };
  }, [fetcher]);

  const reload = useCallback(async () => {
    const seq = ++seqRef.current;
    setState((s) => ({ ...s, error: null, reloading: true }));
    try {
      const data = await fetcher();
      if (seq === seqRef.current) setState({ source: fetcher, data, error: null, reloading: false });
    } catch (error) {
      if (seq === seqRef.current) setState((s) => ({ ...s, source: fetcher, error, reloading: false }));
    }
  }, [fetcher]);

  const loading = state.reloading || state.source !== fetcher;
  return { data: state.data, error: state.error, loading, reload };
}
