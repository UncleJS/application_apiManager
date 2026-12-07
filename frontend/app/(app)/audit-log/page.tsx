// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
"use client";

import { useCallback, useId, useMemo, useState } from "react";
import {
  getAuditActions,
  getAuditLogs,
  getOrgs,
  getUsers,
  type AuditItem,
  type AuditQuery,
  type Org,
} from "@/lib/api";
import {
  Button, Card, CardContent, Label, SelectNative,
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui";
import { useAuth } from "@/lib/auth-context";
import { useAsyncData } from "@/lib/useAsyncData";
import { normalizeRole } from "@/lib/utils";
import { formatLocalDateTime, formatUtcOffset } from "@/lib/datetime";
import { auditDateRange, formatChanges, formatTarget } from "@/lib/auditLog";
import DateOnlyInput from "@/components/DateOnlyInput";
import ErrorBanner from "@/components/ErrorBanner";
import RoleGate from "@/components/RoleGate";
import { getErrorMessage } from "@/lib/page-utils";

const ENTITIES = ["user", "org", "api", "window", "permission", "gateway_token", "session"];
const PAGE_SIZE = 50;

function Changes({ item }: { item: AuditItem }) {
  const changes = formatChanges(item.changes);
  if (changes.length === 0) return <span>—</span>;
  return (
    <ul className="space-y-0.5 font-mono text-xs">
      {changes.map((c) => (
        <li key={c.field} className="break-words">{c.text}</li>
      ))}
    </ul>
  );
}

function Metadata({ item }: { item: AuditItem }) {
  const hasMetadata = item.metadata && Object.keys(item.metadata).length > 0;
  if (!hasMetadata) return null;
  return (
    <details className="mt-1 text-xs">
      <summary className="cursor-pointer text-foreground/70">Metadata</summary>
      <pre className="mt-1 max-w-xs overflow-auto whitespace-pre-wrap break-words rounded bg-muted p-2 font-mono">
        {JSON.stringify(item.metadata, null, 2)}
      </pre>
    </details>
  );
}

export default function AuditLogPage() {
  const { user: me } = useAuth();
  const role = normalizeRole(me?.role ?? me?.role_name ?? "");
  const isGlobal = role === "global_admin";
  const filterId = useId();

  // Filters
  const [orgId, setOrgId] = useState(0);
  const [userId, setUserId] = useState(0);
  const [action, setAction] = useState("");
  const [entity, setEntity] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");

  const range = useMemo(() => auditDateRange(from, to), [from, to]);

  const query = useMemo<AuditQuery>(
    () => ({
      // The server ignores orgId for an org admin; only send it for a global one.
      orgId: isGlobal ? orgId || undefined : undefined,
      userId: userId || undefined,
      action: action || undefined,
      entity: entity || undefined,
      from: range.from,
      to: range.to,
      limit: PAGE_SIZE,
    }),
    [isGlobal, orgId, userId, action, entity, range],
  );

  // Lists for the filter selects
  const fetchLookups = useCallback(async () => {
    const [ud, ad, od] = await Promise.all([
      getUsers(),
      getAuditActions(),
      isGlobal ? getOrgs() : Promise.resolve({ items: [] as Org[] }),
    ]);
    return { users: ud.items, actions: ad.items, orgs: od.items };
  }, [isGlobal]);
  const { data: lookups, error: lookupError, reload: reloadLookups } = useAsyncData(fetchLookups);

  // First page of the log; changes whenever a filter changes.
  const fetchFirst = useCallback(async () => {
    if (range.error) throw new Error(range.error);
    return getAuditLogs(query);
  }, [query, range.error]);
  const { data, error: loadError, loading, reload } = useAsyncData(fetchFirst);

  // Further pages, kept only for the first page they continue: any new first
  // page (a filter change, even back to earlier values, or a retry) drops them,
  // so their cursor never continues from a different list.
  const [more, setMore] = useState<{ base: unknown; items: AuditItem[]; cursor: string | null } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState("");
  const extra = more && data && more.base === data ? more : null;

  const items = useMemo(() => [...(data?.items ?? []), ...(extra?.items ?? [])], [data, extra]);
  const nextCursor = extra ? extra.cursor : (data?.next_cursor ?? null);

  const loadMore = async () => {
    if (!nextCursor) return;
    setMoreError("");
    setLoadingMore(true);
    try {
      const page = await getAuditLogs({ ...query, cursor: nextCursor });
      setMore({ base: data, items: [...(extra?.items ?? []), ...page.items], cursor: page.next_cursor });
    } catch (err) {
      setMoreError(getErrorMessage(err, "Failed to load more entries"));
    } finally {
      setLoadingMore(false);
    }
  };

  const retry = () => {
    setMore(null);
    setMoreError("");
    void reload();
    if (lookupError) void reloadLookups();
  };

  const error =
    moreError ||
    (loadError ? getErrorMessage(loadError, "Failed to load the audit log") : "") ||
    (lookupError ? getErrorMessage(lookupError, "Failed to load the filter lists") : "");

  const users = lookups?.users ?? [];
  const orgs = lookups?.orgs ?? [];
  const actions = lookups?.actions ?? [];
  const showTable = !loadError;

  return (
    <RoleGate roles={["global_admin", "org_admin"]}>
      <div className="space-y-6">
        <h1 className="text-2xl font-semibold">Audit log</h1>

        {error ? <ErrorBanner message={error} onRetry={retry} /> : null}

        <search className="flex flex-wrap gap-4 items-end" aria-label="Filter audit log">
          {isGlobal && (
            <div className="space-y-1.5">
              <Label htmlFor={`${filterId}-org`}>Organisation</Label>
              <SelectNative
                id={`${filterId}-org`}
                className="w-44"
                value={orgId}
                onChange={(e) => setOrgId(Number(e.target.value))}
              >
                <option value={0}>All organisations</option>
                {orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
              </SelectNative>
            </div>
          )}
          <div className="space-y-1.5">
            <Label htmlFor={`${filterId}-user`}>Actor</Label>
            <SelectNative
              id={`${filterId}-user`}
              className="w-44"
              value={userId}
              onChange={(e) => setUserId(Number(e.target.value))}
            >
              <option value={0}>All actors</option>
              {users.map((u) => <option key={u.id} value={u.id}>{u.username}</option>)}
            </SelectNative>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`${filterId}-action`}>Action</Label>
            <SelectNative
              id={`${filterId}-action`}
              className="w-52"
              value={action}
              onChange={(e) => setAction(e.target.value)}
            >
              <option value="">All actions</option>
              {actions.map((a) => <option key={a} value={a}>{a}</option>)}
            </SelectNative>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`${filterId}-entity`}>Entity</Label>
            <SelectNative
              id={`${filterId}-entity`}
              className="w-40"
              value={entity}
              onChange={(e) => setEntity(e.target.value)}
            >
              <option value="">All entities</option>
              {ENTITIES.map((en) => <option key={en} value={en}>{en}</option>)}
            </SelectNative>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`${filterId}-from`}>From</Label>
            <DateOnlyInput id={`${filterId}-from`} value={from} onChange={setFrom} className="w-40" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`${filterId}-to`}>To</Label>
            <DateOnlyInput id={`${filterId}-to`} value={to} onChange={setTo} className="w-40" />
          </div>
        </search>

        {showTable && (
          <Card>
            <CardContent className="p-0">
              <p className="px-4 pt-3 text-xs text-foreground/70">
                Times are in your local time ({formatUtcOffset()}). Newest first.
              </p>
              <Table caption="Audit log">
                <TableHeader>
                  <TableRow>
                    <TableHead>Time</TableHead>
                    <TableHead>Organisation</TableHead>
                    <TableHead>Actor</TableHead>
                    <TableHead>Action</TableHead>
                    <TableHead>Target</TableHead>
                    <TableHead>Changes</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {loading && (
                    <TableRow><TableCell colSpan={6} className="text-center py-8 text-foreground/70">Loading…</TableCell></TableRow>
                  )}
                  {!loading && items.length === 0 && (
                    <TableRow><TableCell colSpan={6} className="text-center py-8 text-foreground/70">No audit entries found.</TableCell></TableRow>
                  )}
                  {!loading && items.map((item) => (
                    <TableRow key={item.id}>
                      <TableHead scope="row" className="h-auto px-4 py-2.5 font-mono text-xs font-normal text-foreground whitespace-nowrap">
                        {formatLocalDateTime(item.created_at_utc)}
                      </TableHead>
                      <TableCell>{item.organization_name ?? "—"}</TableCell>
                      <TableCell>{item.username ?? "—"}</TableCell>
                      <TableCell className="font-mono text-xs">{item.action}</TableCell>
                      <TableCell>
                        {formatTarget(item.entity, item.target_id)}
                        <Metadata item={item} />
                      </TableCell>
                      <TableCell><Changes item={item} /></TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        )}

        {showTable && !loading && nextCursor && (
          <div>
            <Button variant="outline" onClick={loadMore} disabled={loadingMore}>
              {loadingMore ? "Loading…" : "Load more"}
            </Button>
          </div>
        )}
      </div>
    </RoleGate>
  );
}
