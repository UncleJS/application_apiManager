"use client";

import { useCallback, useEffect, useState } from "react";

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
 * current fetcher (react-hooks/set-state-in-effect).
 */
export function useAsyncData<T>(fetcher: () => Promise<T>) {
  const [state, setState] = useState<State<T>>({
    source: null,
    data: undefined,
    error: null,
    reloading: false,
  });

  useEffect(() => {
    let active = true;
    fetcher().then(
      (data) => {
        if (active) setState({ source: fetcher, data, error: null, reloading: false });
      },
      (error: unknown) => {
        if (active) setState((s) => ({ ...s, source: fetcher, error, reloading: false }));
      }
    );
    return () => {
      active = false;
    };
  }, [fetcher]);

  const reload = useCallback(async () => {
    setState((s) => ({ ...s, error: null, reloading: true }));
    try {
      const data = await fetcher();
      setState({ source: fetcher, data, error: null, reloading: false });
    } catch (error) {
      setState((s) => ({ ...s, source: fetcher, error, reloading: false }));
    }
  }, [fetcher]);

  const loading = state.reloading || state.source !== fetcher;
  return { data: state.data, error: state.error, loading, reload };
}
