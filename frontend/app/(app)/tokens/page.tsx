// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
"use client";

import { useCallback, useId, useRef, useState } from "react";
import {
  createToken,
  getAllTokens,
  getMyTokens,
  getTokenScopes,
  revokeToken,
  type GatewayToken,
  type GatewayTokenCreated,
  type GatewayTokenScope,
} from "@/lib/api";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Dialog,
  FormError,
  Input,
  Label,
  SelectNative,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  VisuallyHidden,
  useFormError,
} from "@/components/ui";
import { Copy, KeySquare, Plus, ShieldOff } from "lucide-react";
import ErrorBanner from "@/components/ErrorBanner";
import { useAuth } from "@/lib/auth-context";
import { useAsyncData } from "@/lib/useAsyncData";
import { normalizeRole } from "@/lib/utils";
import { formatLocalDateTime, formatUtcOffset } from "@/lib/datetime";
import { getErrorMessage } from "@/lib/page-utils";
import {
  defaultTokenTtl,
  tokenExpiresAt,
  tokenStateOf,
  tokenTtlLabel,
  tokenTtlOptions,
} from "@/lib/gatewayTokens";

const NAME_MAX = 100;

function StateBadge({ token }: { token: GatewayToken }) {
  const state = tokenStateOf(token);
  return (
    <Badge variant={state === "active" ? "success" : state === "revoked" ? "destructive" : "secondary"}>
      {state}
    </Badge>
  );
}

function TokensTable({
  caption,
  tokens,
  loading,
  showOwner,
  onRevoke,
}: {
  caption: string;
  tokens: GatewayToken[];
  loading: boolean;
  showOwner: boolean;
  onRevoke: (token: GatewayToken) => void;
}) {
  const columns = showOwner ? 9 : 7;
  return (
    <Table caption={caption} captionHidden={false}>
      <TableHeader>
        <TableRow>
          <TableHead>Name</TableHead>
          <TableHead>Prefix</TableHead>
          {showOwner && <TableHead>Owner</TableHead>}
          {showOwner && <TableHead>Organisation</TableHead>}
          <TableHead>APIs</TableHead>
          <TableHead>Created</TableHead>
          <TableHead>Expires</TableHead>
          <TableHead>Last used</TableHead>
          <TableHead>Status</TableHead>
          <TableHead><VisuallyHidden>Actions</VisuallyHidden></TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {loading && (
          <TableRow><TableCell colSpan={columns + 1} className="py-8 text-center text-foreground/70">Loading…</TableCell></TableRow>
        )}
        {!loading && tokens.length === 0 && (
          <TableRow><TableCell colSpan={columns + 1} className="py-8 text-center text-foreground/70">No tokens.</TableCell></TableRow>
        )}
        {tokens.map((t) => (
          <TableRow key={t.id}>
            <TableCell className="font-medium">{t.name}</TableCell>
            <TableCell className="font-mono text-xs">{t.token_prefix}</TableCell>
            {showOwner && <TableCell>{t.username}</TableCell>}
            {showOwner && <TableCell>{t.organization_name}</TableCell>}
            <TableCell className="text-xs">{t.apis.map((a) => a.name).join(", ") || "—"}</TableCell>
            <TableCell className="font-mono text-xs">{formatLocalDateTime(t.created_at_utc)}</TableCell>
            <TableCell className="font-mono text-xs">{formatLocalDateTime(t.expires_at_utc)}</TableCell>
            <TableCell className="font-mono text-xs">{t.last_used_at_utc ? formatLocalDateTime(t.last_used_at_utc) : "never"}</TableCell>
            <TableCell><StateBadge token={t} /></TableCell>
            <TableCell>
              {tokenStateOf(t) === "active" && (
                <Button variant="destructive" size="sm" onClick={() => onRevoke(t)}>
                  <ShieldOff className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
                  Revoke<VisuallyHidden> token {t.name} ({t.token_prefix})</VisuallyHidden>
                </Button>
              )}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

/** The new token, shown once, with a copy button. */
function SecretPanel({ created, onDone }: { created: GatewayTokenCreated; onDone: () => void }) {
  const inputId = useId();
  const noteId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [copyStatus, setCopyStatus] = useState("");

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(created.token);
      setCopyStatus("Token copied to the clipboard.");
    } catch {
      // No clipboard access (insecure context, permission): select it for a manual copy.
      inputRef.current?.focus();
      inputRef.current?.select();
      setCopyStatus("Copy failed. The token is selected: press Ctrl+C to copy it.");
    }
  };

  return (
    <div className="space-y-4">
      <p id={noteId} className="rounded-md border border-border bg-accent px-3 py-2 text-sm">
        Copy this token now. It is shown only once and cannot be retrieved later.
        Send it as <code className="font-mono">Authorization: Bearer &lt;token&gt;</code> to the gateway.
      </p>
      <div className="space-y-1.5">
        <Label htmlFor={inputId}>Your new token</Label>
        <div className="flex gap-2">
          <Input
            ref={inputRef}
            id={inputId}
            readOnly
            value={created.token}
            className="font-mono text-xs"
            aria-describedby={noteId}
            onFocus={(e) => e.currentTarget.select()}
            data-testid="new-token-value"
          />
          <Button type="button" variant="outline" onClick={copy}>
            <Copy className="mr-1 h-4 w-4" aria-hidden="true" />
            Copy<VisuallyHidden> token</VisuallyHidden>
          </Button>
        </div>
        <p role="status" aria-live="polite" className="min-h-5 text-sm text-foreground/70">{copyStatus}</p>
      </div>
      <p className="text-sm text-foreground/70">Expires {formatLocalDateTime(created.expires_at_utc)} (your local time).</p>
      <div className="flex justify-end">
        <Button type="button" onClick={onDone}>Done</Button>
      </div>
    </div>
  );
}

export default function TokensPage() {
  const { user: me } = useAuth();
  const role = normalizeRole(me?.role ?? me?.role_name ?? "");
  const isAdmin = role === "global_admin" || role === "org_admin";

  const fetchPage = useCallback(async () => {
    const [mine, scopes, all] = await Promise.all([
      getMyTokens(),
      getTokenScopes(),
      isAdmin ? getAllTokens() : Promise.resolve({ items: [] as GatewayToken[] }),
    ]);
    return { mine: mine.items, maxDays: mine.max_ttl_days, scopes: scopes.items, all: all.items };
  }, [isAdmin]);
  const { data, error: loadError, loading, reload } = useAsyncData(fetchPage);
  const [actionError, setActionError] = useState("");

  // Create dialog
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [apiIds, setApiIds] = useState<number[]>([]);
  const [ttlDays, setTtlDays] = useState(30);
  const [saving, setSaving] = useState(false);
  const [created, setCreated] = useState<GatewayTokenCreated | null>(null);
  const errors = useFormError();
  const formId = useId();

  const maxDays = data?.maxDays ?? 90;
  const scopes: GatewayTokenScope[] = data?.scopes ?? [];
  const showOrgInScope = role === "global_admin";

  const openCreate = () => {
    errors.clear();
    setName("");
    setApiIds([]);
    setTtlDays(defaultTokenTtl(maxDays));
    setCreated(null);
    setOpen(true);
  };

  const closeDialog = () => {
    // Forget the secret as soon as the dialog closes.
    setCreated(null);
    setOpen(false);
  };

  const toggleApi = (id: number) => {
    errors.clearField("apis");
    setApiIds((current) => (current.includes(id) ? current.filter((x) => x !== id) : [...current, id]));
  };

  const handleCreate = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      errors.fail("Name is required", "name");
      return;
    }
    if (trimmed.length > NAME_MAX) {
      errors.fail(`Name must be at most ${NAME_MAX} characters`, "name");
      return;
    }
    if (apiIds.length === 0) {
      errors.fail("Choose at least one API", "apis");
      return;
    }
    setSaving(true);
    errors.clear();
    try {
      const result = await createToken({ name: trimmed, apiIds, expiresAt: tokenExpiresAt(ttlDays) });
      setCreated(result);
      await reload();
    } catch (err) {
      errors.fail(getErrorMessage(err, "Failed to create token"));
    } finally {
      setSaving(false);
    }
  };

  const handleRevoke = async (token: GatewayToken) => {
    if (!confirm(`Revoke token "${token.name}" (${token.token_prefix})? Clients using it stop working at once.`)) return;
    setActionError("");
    try {
      await revokeToken(token.id);
      await reload();
    } catch (err) {
      setActionError(getErrorMessage(err, "Failed to revoke token"));
    }
  };

  const retry = () => {
    setActionError("");
    void reload();
  };

  const error = actionError || (loadError ? getErrorMessage(loadError, "Failed to load tokens") : "");

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold">API tokens</h1>
        <Button onClick={openCreate} disabled={loading || scopes.length === 0}>
          <Plus className="mr-1 h-4 w-4" aria-hidden="true" />
          New token
        </Button>
      </div>
      <p className="max-w-3xl text-sm text-foreground/70">
        Gateway API tokens let scripts and services call the gateway with
        <code className="mx-1 font-mono">Authorization: Bearer &lt;token&gt;</code>.
        A token reaches only the APIs you choose, and only while you can reach them yourself.
        Tokens expire after at most {maxDays} days.
      </p>

      {error ? <ErrorBanner message={error} onRetry={retry} /> : null}
      {!loading && !error && scopes.length === 0 ? (
        <p className="text-sm text-foreground/70">There are no APIs you can put in a token.</p>
      ) : null}

      <Card>
        <CardHeader><CardTitle className="flex items-center gap-2 text-base"><KeySquare className="h-4 w-4" aria-hidden="true" />My tokens</CardTitle></CardHeader>
        <CardContent className="p-0">
          <p className="px-4 pb-1 text-xs text-foreground/70">Times are in your local time ({formatUtcOffset()}).</p>
          <TokensTable caption="My API tokens" tokens={data?.mine ?? []} loading={loading} showOwner={false} onRevoke={handleRevoke} />
        </CardContent>
      </Card>

      {isAdmin && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">
              {role === "global_admin" ? "All tokens" : "Tokens in your organisation"}
            </CardTitle>
          </CardHeader>
          <CardContent className="p-0">
            <TokensTable
              caption={role === "global_admin" ? "All API tokens" : "API tokens of your organisation's users"}
              tokens={data?.all ?? []}
              loading={loading}
              showOwner
              onRevoke={handleRevoke}
            />
          </CardContent>
        </Card>
      )}

      <Dialog open={open} onClose={closeDialog} dismissible={!saving} title={created ? "Token created" : "New API token"}>
        {created ? (
          <SecretPanel created={created} onDone={closeDialog} />
        ) : (
          <form className="space-y-4" onSubmit={handleCreate} noValidate>
            <div className="space-y-1.5">
              <Label htmlFor={errors.fieldId("name")}>Name</Label>
              <Input
                id={errors.fieldId("name")}
                value={name}
                onChange={(e) => {
                  errors.clearField("name");
                  setName(e.target.value);
                }}
                placeholder="e.g. nightly-export"
                required
                maxLength={NAME_MAX}
                autoComplete="off"
                {...errors.describe("name")}
              />
            </div>
            <fieldset>
              <legend className="mb-2 text-sm font-semibold">APIs this token may call</legend>
              <div className="grid max-h-64 grid-cols-1 gap-2 overflow-y-auto sm:grid-cols-2">
                {scopes.map((api, index) => {
                  // The first box is the focus target for "Choose at least one API".
                  const id = index === 0 ? errors.fieldId("apis") : `${formId}-api-${api.id}`;
                  return (
                    <div
                      key={api.id}
                      className="flex items-center gap-2 rounded-md border border-border bg-input px-3 py-2 text-sm transition-colors hover:border-primary/50"
                    >
                      <input
                        id={id}
                        type="checkbox"
                        checked={apiIds.includes(api.id)}
                        onChange={() => toggleApi(api.id)}
                        className="accent-primary"
                        {...(index === 0 ? errors.describe("apis") : {})}
                      />
                      <label htmlFor={id} className="flex-1 cursor-pointer">
                        {api.name}
                        <span className="ml-1 font-mono text-xs text-foreground/70">{api.base_path}</span>
                        {showOrgInScope ? <span className="ml-1 text-xs text-foreground/70">({api.organization_name})</span> : null}
                      </label>
                    </div>
                  );
                })}
              </div>
            </fieldset>
            <div className="space-y-1.5">
              <Label htmlFor={errors.fieldId("ttl")}>Expires in</Label>
              <SelectNative
                id={errors.fieldId("ttl")}
                className="w-44"
                value={ttlDays}
                onChange={(e) => setTtlDays(Number(e.target.value))}
              >
                {tokenTtlOptions(maxDays).map((days) => (
                  <option key={days} value={days}>{tokenTtlLabel(days)}</option>
                ))}
              </SelectNative>
            </div>
            <FormError id={errors.errorId} message={errors.message} />
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={closeDialog} disabled={saving}>Cancel</Button>
              <Button type="submit" disabled={saving}>
                Create token
              </Button>
            </div>
          </form>
        )}
      </Dialog>
    </div>
  );
}
