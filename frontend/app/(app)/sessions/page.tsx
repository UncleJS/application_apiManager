// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
"use client";

import { useCallback, useId, useMemo, useState } from "react";
import {
  getOrgs, getSessions, getUsers, revokeSession,
  type Org, type Session,
} from "@/lib/api";
import {
  Badge, Button, Card, CardContent, Label, SelectNative,
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow, VisuallyHidden,
} from "@/components/ui";
import { useAuth } from "@/lib/auth-context";
import { useAsyncData } from "@/lib/useAsyncData";
import { normalizeRole } from "@/lib/utils";
import { formatLocalDateTime, formatUtcOffset, parseApiUtc } from "@/lib/datetime";
import { ShieldOff } from "lucide-react";
import ErrorBanner from "@/components/ErrorBanner";
import RoleGate from "@/components/RoleGate";
import { getErrorMessage } from "@/lib/page-utils";

function getSessionStatus(s: Session): "active" | "revoked" | "expired" {
  if (s.revoked_at_utc) return "revoked";
  const expiresAt = parseApiUtc(s.expires_at_utc);
  if (expiresAt && expiresAt < new Date()) return "expired";
  return "active";
}

export default function SessionsPage() {
  const { user: me } = useAuth();
  const role = normalizeRole(me?.role ?? me?.role_name ?? "");
  const orgId = me?.organization_id ?? 0;

  const fetchPage = useCallback(async () => {
    const opts = role === "global_admin" ? {} : { orgId };
    const [sd, ud, od] = await Promise.all([
      getSessions(opts),
      getUsers(),
      role === "global_admin" ? getOrgs() : Promise.resolve({ items: [] as Org[] }),
    ]);
    return { sessions: sd.items, users: ud.items, orgs: od.items };
  }, [orgId, role]);
  const { data, error: loadError, loading, reload } = useAsyncData(fetchPage);
  const [actionError, setActionError] = useState("");

  // Filters
  const [filterUserId, setFilterUserId] = useState<number>(0);
  const [filterOrgId, setFilterOrgId] = useState<number>(0);
  const [filterStatus, setFilterStatus] = useState<string>("all");
  const filterId = useId();

  const users = useMemo(() => data?.users ?? [], [data]);
  const orgs = useMemo(() => data?.orgs ?? [], [data]);

  const retry = () => {
    setActionError("");
    void reload();
  };

  const handleRevoke = async (id: number) => {
    if (!confirm("Revoke this session?")) return;
    setActionError("");
    try {
      await revokeSession(id);
      await reload();
    } catch (err) {
      setActionError(getErrorMessage(err, "Failed to revoke session"));
    }
  };

  const error = actionError || (loadError ? getErrorMessage(loadError, "Failed to load sessions") : "");

  const filtered = useMemo(() => {
    return (data?.sessions ?? []).filter((s: Session) => {
      if (filterUserId && Number(s.user_id) !== Number(filterUserId)) return false;
      if (filterOrgId && Number(s.organization_id) !== Number(filterOrgId)) return false;
      const status = getSessionStatus(s);
      if (filterStatus !== "all" && status !== filterStatus) return false;
      return true;
    });
  }, [data, filterUserId, filterOrgId, filterStatus]);

  const visibleOrgs = role === "global_admin" ? orgs : orgs.filter((o) => Number(o.id) === Number(orgId));

  return (
    <RoleGate roles={["global_admin", "org_admin"]}>
    <div className="space-y-6">
      <h1 className="text-2xl font-semibold">Sessions</h1>

      {error ? <ErrorBanner message={error} onRetry={retry} /> : null}

      {/* Filters */}
      <search className="flex flex-wrap gap-4 items-end" aria-label="Filter sessions">
        {role === "global_admin" && (
          <div className="space-y-1.5">
            <Label htmlFor={`${filterId}-org`}>Organisation</Label>
            <SelectNative
              id={`${filterId}-org`}
              className="w-44"
              value={filterOrgId}
              onChange={(e) => setFilterOrgId(Number(e.target.value))}
            >
              <option value={0}>All organisations</option>
              {visibleOrgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
            </SelectNative>
          </div>
        )}
        <div className="space-y-1.5">
          <Label htmlFor={`${filterId}-user`}>User</Label>
          <SelectNative
            id={`${filterId}-user`}
            className="w-44"
            value={filterUserId}
            onChange={(e) => setFilterUserId(Number(e.target.value))}
          >
            <option value={0}>All users</option>
            {users.map((u) => <option key={u.id} value={u.id}>{u.username}</option>)}
          </SelectNative>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={`${filterId}-status`}>Status</Label>
          <SelectNative
            id={`${filterId}-status`}
            className="w-36"
            value={filterStatus}
            onChange={(e) => setFilterStatus(e.target.value)}
          >
            <option value="all">All</option>
            <option value="active">Active</option>
            <option value="revoked">Revoked</option>
            <option value="expired">Expired</option>
          </SelectNative>
        </div>
      </search>

      <Card>
        <CardContent className="p-0">
          <p className="px-4 pt-3 text-xs text-foreground/70">Times are in your local time ({formatUtcOffset()}).</p>
          <Table caption="Sessions">
            <TableHeader>
              <TableRow>
                <TableHead>User</TableHead>
                <TableHead>Organisation</TableHead>
                <TableHead>IP</TableHead>
                <TableHead>Created</TableHead>
                <TableHead>Last Active</TableHead>
                <TableHead>Expires</TableHead>
                <TableHead>Status</TableHead>
                <TableHead><VisuallyHidden>Actions</VisuallyHidden></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {loading && (
                <TableRow><TableCell colSpan={8} className="text-center py-8 text-foreground/70">Loading…</TableCell></TableRow>
              )}
              {!loading && filtered.length === 0 && (
                <TableRow><TableCell colSpan={8} className="text-center py-8 text-foreground/70">No sessions found.</TableCell></TableRow>
              )}
              {filtered.map((s) => {
                const status = getSessionStatus(s);
                return (
                  <TableRow key={s.id}>
                    <TableCell className="font-medium">{s.username}</TableCell>
                    <TableCell>{s.organization_name}</TableCell>
                    <TableCell className="font-mono text-xs text-foreground/70">{s.client_ip ?? "—"}</TableCell>
                    <TableCell className="font-mono text-xs">{formatLocalDateTime(s.created_at_utc)}</TableCell>
                    <TableCell className="font-mono text-xs">{formatLocalDateTime(s.last_activity_utc)}</TableCell>
                    <TableCell className="font-mono text-xs">{formatLocalDateTime(s.expires_at_utc)}</TableCell>
                    <TableCell>
                      <Badge
                        variant={status === "active" ? "success" : status === "revoked" ? "destructive" : "secondary"}
                      >
                        {status}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      {status === "active" && (
                        <Button
                          variant="destructive"
                          size="sm"
                          onClick={() => handleRevoke(s.id)}
                        >
                          <ShieldOff className="h-3.5 w-3.5 mr-1" aria-hidden="true" />
                          Revoke<VisuallyHidden> session of {s.username} created {formatLocalDateTime(s.created_at_utc)}</VisuallyHidden>
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
    </RoleGate>
  );
}
