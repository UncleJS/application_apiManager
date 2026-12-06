// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
"use client";

import { useEffect, useId, useRef, useState } from "react";
import { assignPermission, getApis, getPermissions, unassignPermission, type ApiRecord } from "@/lib/api";

interface Props {
  userId: number;
  organizationId: number;
}

export default function PermissionsEditor({ userId, organizationId }: Props) {
  const [apis, setApis] = useState<ApiRecord[]>([]);
  const [assigned, setAssigned] = useState<number[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const pending = useRef(new Set<number>());
  const idBase = useId();

  // The parent mounts a new editor per user, so this loads once per subject.
  // State is set only in the promise callbacks (react-hooks/set-state-in-effect).
  useEffect(() => {
    let active = true;
    Promise.all([getApis(), getPermissions(userId)]).then(
      ([apiData, permData]) => {
        if (!active) return;
        setApis(apiData.items.filter((a) => Number(a.organization_id) === Number(organizationId)));
        setAssigned(permData.items);
        setError("");
        setLoading(false);
      },
      (err: unknown) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : "Failed to load permissions");
        setLoading(false);
      }
    );
    return () => {
      active = false;
    };
  }, [organizationId, userId]);

  const toggle = async (apiId: number) => {
    if (pending.current.has(apiId)) {
      return;
    }
    pending.current.add(apiId);
    const wasAssigned = assigned.includes(apiId);
    setError("");
    setAssigned((current) =>
      wasAssigned ? current.filter((id) => id !== apiId) : [...current, apiId]
    );

    try {
      if (wasAssigned) {
        await unassignPermission({ userId, apiId });
      } else {
        await assignPermission({ userId, apiId });
      }
    } catch (err) {
      setAssigned((current) =>
        wasAssigned ? (current.includes(apiId) ? current : [...current, apiId]) : current.filter((id) => id !== apiId)
      );
      setError(err instanceof Error ? err.message : "Failed to update permissions");
    } finally {
      pending.current.delete(apiId);
    }
  };

  if (loading) return <p className="text-sm text-foreground/70">Loading permissions…</p>;
  if (apis.length === 0 && !error) return <p className="text-sm text-foreground/70">No APIs in this organisation.</p>;

  return (
    <div className="space-y-2">
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
      <fieldset>
        <legend className="mb-2 text-sm font-semibold">Assigned APIs</legend>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {apis.map((api) => {
            const checkboxId = `${idBase}-api-${api.id}`;
            return (
              <div
                key={api.id}
                className="flex items-center gap-2 rounded-md border border-border bg-input px-3 py-2 text-sm hover:border-primary/50 transition-colors"
              >
                <input
                  id={checkboxId}
                  type="checkbox"
                  checked={assigned.includes(api.id)}
                  onChange={() => toggle(api.id)}
                  className="accent-primary"
                />
                <label htmlFor={checkboxId} className="flex-1 cursor-pointer">{api.name}</label>
              </div>
            );
          })}
        </div>
      </fieldset>
    </div>
  );
}
