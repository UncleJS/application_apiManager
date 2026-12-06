// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
"use client";

import { Fragment, useCallback, useState } from "react";
import {
  archiveApi, createApi, getApis, getOrgs, unarchiveApi, updateApi,
  type ApiRecord, type Org,
} from "@/lib/api";
import {
  Badge, Button, Card, CardContent,
  Dialog, FormError, Input, Label, SelectNative,
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
  VisuallyHidden, useFormError,
} from "@/components/ui";
import WindowsEditor from "@/components/WindowsEditor";
import { useAuth } from "@/lib/auth-context";
import { useAsyncData } from "@/lib/useAsyncData";
import { normalizeRole } from "@/lib/utils";
import { Plus, Pencil, Archive, ChevronDown, ChevronUp } from "lucide-react";
import ErrorBanner from "@/components/ErrorBanner";
import RoleGate from "@/components/RoleGate";
import { getErrorMessage } from "@/lib/page-utils";

type ApiForm = {
  name: string;
  basePath: string;
  targetUrl: string;
  isPublic: boolean;
  isEnabled: boolean;
  alwaysOn: boolean;
  organizationId: number;
};

const EMPTY_FORM: ApiForm = {
  name: "", basePath: "", targetUrl: "",
  isPublic: false, isEnabled: true, alwaysOn: false,
  organizationId: 0,
};

const FLAGS = [
  { key: "isPublic", label: "Public" },
  { key: "isEnabled", label: "Enabled" },
  { key: "alwaysOn", label: "Always On" },
] as const;

/** Client-side checks; returns the field in error and its message, or null. */
function validateApiForm(form: ApiForm, requireTarget: boolean): { field: keyof ApiForm; message: string } | null {
  if (form.name.trim().length < 2) {
    return { field: "name", message: "Name must be at least 2 characters" };
  }
  if (!form.basePath.startsWith("/") || form.basePath.trim().length < 2) {
    return { field: "basePath", message: "Base path must start with / and be at least 2 characters" };
  }
  if (!requireTarget && !form.targetUrl.trim()) return null;
  try {
    const target = new URL(form.targetUrl);
    if (!["http:", "https:"].includes(target.protocol)) {
      return { field: "targetUrl", message: "Target URL must use http or https" };
    }
  } catch {
    return { field: "targetUrl", message: "Target URL must be a valid absolute URL" };
  }
  return null;
}

function ApiFormFields({
  form,
  setForm,
  orgOptions,
  showOrg,
  errors,
  targetPlaceholder,
}: {
  form: ApiForm;
  setForm: (update: (f: ApiForm) => ApiForm) => void;
  orgOptions: Org[];
  showOrg: boolean;
  errors: ReturnType<typeof useFormError>;
  targetPlaceholder?: string;
}) {
  const edit = <K extends keyof ApiForm>(key: K, value: ApiForm[K]) => {
    errors.clearField(key);
    setForm((f) => ({ ...f, [key]: value }));
  };
  return (
    <div className="grid grid-cols-2 gap-4">
      <div className="col-span-2 space-y-1.5">
        <Label htmlFor={errors.fieldId("name")}>Name</Label>
        <Input
          id={errors.fieldId("name")}
          value={form.name}
          onChange={(e) => edit("name", e.target.value)}
          required
          minLength={2}
          autoComplete="off"
          {...errors.describe("name")}
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={errors.fieldId("basePath")}>Base Path</Label>
        <Input
          id={errors.fieldId("basePath")}
          value={form.basePath}
          onChange={(e) => edit("basePath", e.target.value)}
          placeholder="/api/v1/..."
          required
          autoComplete="off"
          spellCheck={false}
          autoCapitalize="none"
          {...errors.describe("basePath")}
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={errors.fieldId("targetUrl")}>Target URL</Label>
        <Input
          id={errors.fieldId("targetUrl")}
          type="url"
          value={form.targetUrl}
          onChange={(e) => edit("targetUrl", e.target.value)}
          placeholder={targetPlaceholder}
          autoComplete="off"
          spellCheck={false}
          autoCapitalize="none"
          {...errors.describe("targetUrl")}
        />
      </div>
      {showOrg && (
        <div className="space-y-1.5">
          <Label htmlFor={errors.fieldId("organizationId")}>Organisation</Label>
          <SelectNative
            id={errors.fieldId("organizationId")}
            value={form.organizationId}
            onChange={(e) => edit("organizationId", Number(e.target.value))}
          >
            {orgOptions.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
          </SelectNative>
        </div>
      )}
      <fieldset className="col-span-2">
        <legend className="visually-hidden">Options</legend>
        <div className="flex items-center gap-4">
          {FLAGS.map(({ key, label }) => (
            <div key={key} className="flex items-center gap-2 text-sm">
              <input
                id={errors.fieldId(key)}
                type="checkbox"
                checked={form[key]}
                onChange={(e) => edit(key, e.target.checked)}
              />
              <label htmlFor={errors.fieldId(key)} className="cursor-pointer">{label}</label>
            </div>
          ))}
        </div>
      </fieldset>
    </div>
  );
}

export default function ApisPage() {
  const { user: me } = useAuth();
  const role = normalizeRole(me?.role ?? me?.role_name ?? "");
  const orgId = me?.organization_id ?? 0;
  const isAdmin = role === "global_admin" || role === "org_admin";

  const fetchPage = useCallback(async () => {
    const [ad, od] = await Promise.all([
      getApis(),
      role === "user" ? Promise.resolve({ items: [] as Org[] }) : getOrgs(),
    ]);
    const apis = role === "global_admin" ? ad.items : ad.items.filter((a) => Number(a.organization_id) === Number(orgId));
    return { apis, orgs: od.items };
  }, [orgId, role]);
  const { data, error: loadError, loading, reload } = useAsyncData(fetchPage);
  const apis = data?.apis ?? [];
  const orgs = data?.orgs ?? [];

  const [actionError, setActionError] = useState("");
  const [expandedId, setExpandedId] = useState<number | null>(null);

  // Create modal
  const [showCreate, setShowCreate] = useState(false);
  const [createForm, setCreateForm] = useState<ApiForm>(EMPTY_FORM);
  const createErrors = useFormError();

  // Edit modal
  const [editTarget, setEditTarget] = useState<ApiRecord | null>(null);
  const [editForm, setEditForm] = useState<ApiForm>(EMPTY_FORM);
  const editErrors = useFormError();
  const [saving, setSaving] = useState(false);

  const defaultOrgId = role === "global_admin" ? (orgs[0]?.id ?? 0) : orgId;
  const visibleOrgs = role === "global_admin" ? orgs : orgs.filter((o) => o.id === orgId);

  const retry = () => {
    setActionError("");
    void reload();
  };

  const openCreate = () => {
    createErrors.clear();
    setShowCreate(true);
  };

  const handleCreate = async (event: React.FormEvent) => {
    event.preventDefault();
    const invalid = validateApiForm(createForm, true);
    if (invalid) {
      createErrors.fail(invalid.message, invalid.field);
      return;
    }
    setSaving(true);
    createErrors.clear();
    try {
      await createApi({
        ...createForm,
        organizationId: createForm.organizationId || defaultOrgId,
      });
      setShowCreate(false);
      setCreateForm(EMPTY_FORM);
      await reload();
    } catch (err) {
      createErrors.fail(getErrorMessage(err, "Failed to create API"));
    } finally {
      setSaving(false);
    }
  };

  const handleEditOpen = (api: ApiRecord) => {
    editErrors.clear();
    setEditTarget(api);
    setEditForm({
      name: api.name,
      basePath: api.base_path,
      // Plain users don't get target_url; admins (who can edit) always do.
      targetUrl: api.target_url ?? "",
      isPublic: api.is_public,
      isEnabled: api.is_enabled,
      alwaysOn: api.always_on,
      organizationId: api.organization_id,
    });
  };

  const handleEditSave = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!editTarget) return;
    const invalid = validateApiForm(editForm, false);
    if (invalid) {
      editErrors.fail(invalid.message, invalid.field);
      return;
    }
    setSaving(true);
    editErrors.clear();
    try {
      await updateApi(editTarget.id, {
        name: editForm.name,
        basePath: editForm.basePath,
        // Empty means "keep the current target".
        targetUrl: editForm.targetUrl.trim() || undefined,
        isPublic: editForm.isPublic,
        isEnabled: editForm.isEnabled,
        alwaysOn: editForm.alwaysOn,
        organizationId: editForm.organizationId,
      });
      setEditTarget(null);
      await reload();
    } catch (err) {
      editErrors.fail(getErrorMessage(err, "Failed to update API"));
    } finally {
      setSaving(false);
    }
  };

  const handleUnarchive = async (id: number) => {
    setActionError("");
    try {
      await unarchiveApi(id);
      await reload();
    } catch (err) {
      setActionError(getErrorMessage(err, "Failed to unarchive API"));
    }
  };

  const handleArchive = async (id: number) => {
    if (!confirm("Archive this API?")) return;
    setActionError("");
    try {
      await archiveApi(id);
      await reload();
    } catch (err) {
      setActionError(getErrorMessage(err, "Failed to archive API"));
    }
  };

  const toggleExpand = (id: number) => {
    setExpandedId((prev) => (prev === id ? null : id));
  };

  const error = actionError || (loadError ? getErrorMessage(loadError, "Failed to load APIs") : "");

  return (
    <RoleGate roles={["global_admin", "org_admin", "user"]}>
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-semibold">APIs</h1>
        {isAdmin && (
          <Button onClick={openCreate}>
            <Plus className="h-4 w-4 mr-1" aria-hidden="true" /> Add API
          </Button>
        )}
      </div>

      {error ? <ErrorBanner message={error} onRetry={retry} /> : null}

      <Card>
        <CardContent className="p-0">
          <Table caption="APIs">
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>Base Path</TableHead>
                <TableHead>Organisation</TableHead>
                <TableHead>Public</TableHead>
                <TableHead>Enabled</TableHead>
                <TableHead className="text-right">
                  {isAdmin ? "Actions" : <VisuallyHidden>Actions</VisuallyHidden>}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {loading && (
                <TableRow><TableCell colSpan={6} className="text-center py-8 text-foreground/70">Loading…</TableCell></TableRow>
              )}
              {!loading && apis.length === 0 && (
                <TableRow><TableCell colSpan={6} className="text-center py-8 text-foreground/70">No APIs found.</TableCell></TableRow>
              )}
              {apis.map((api) => {
                const expanded = expandedId === api.id;
                const detailsId = `api-${api.id}-windows`;
                return (
                <Fragment key={api.id}>
                  <TableRow>
                    <TableCell className="font-medium">{api.name}</TableCell>
                    <TableCell className="font-mono text-xs text-foreground/70">{api.base_path}</TableCell>
                    <TableCell>{api.organization_name}</TableCell>
                    <TableCell>
                      <Badge variant={api.is_public ? "success" : "secondary"}>
                        {api.is_public ? "Yes" : "No"}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      <Badge variant={api.is_enabled ? "default" : "secondary"}>
                        {api.is_enabled ? "Enabled" : "Disabled"}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      <div className="flex justify-end gap-1 flex-wrap">
                        {isAdmin && (
                          <>
                            <Button variant="outline" size="sm" onClick={() => handleEditOpen(api)}>
                              <Pencil className="h-3.5 w-3.5 mr-1" aria-hidden="true" />Edit<VisuallyHidden> {api.name}</VisuallyHidden>
                            </Button>
                            <Button
                              variant="ghost" size="sm"
                              className={expanded ? "text-primary" : "text-foreground/70"}
                              onClick={() => toggleExpand(api.id)}
                              aria-expanded={expanded}
                              aria-controls={detailsId}
                            >
                              Windows<VisuallyHidden> for {api.name}</VisuallyHidden>
                              {expanded ? <ChevronUp className="h-3.5 w-3.5 ml-1" aria-hidden="true" /> : <ChevronDown className="h-3.5 w-3.5 ml-1" aria-hidden="true" />}
                            </Button>
                            {api.is_enabled ? (
                              <Button variant="destructive" size="sm" onClick={() => handleArchive(api.id)}>
                                <Archive className="h-3.5 w-3.5 mr-1" aria-hidden="true" />Archive<VisuallyHidden> {api.name}</VisuallyHidden>
                              </Button>
                            ) : (
                              <Button variant="outline" size="sm" onClick={() => handleUnarchive(api.id)}>
                                Unarchive<VisuallyHidden> {api.name}</VisuallyHidden>
                              </Button>
                            )}
                          </>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                  {expanded && (
                    <TableRow id={detailsId}>
                      <TableCell colSpan={6} className="bg-muted/20 p-4">
                        <WindowsEditor subjectType="api" subjectId={api.id} subjectName={api.name} />
                      </TableCell>
                    </TableRow>
                  )}
                </Fragment>
                );
              })}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      {/* Create Dialog */}
      <Dialog open={showCreate} onClose={() => setShowCreate(false)} dismissible={!saving} title="Add API">
        <form className="space-y-4" onSubmit={handleCreate} noValidate>
          <ApiFormFields
            form={{ ...createForm, organizationId: createForm.organizationId || defaultOrgId }}
            setForm={setCreateForm}
            orgOptions={visibleOrgs}
            showOrg={role === "global_admin"}
            errors={createErrors}
            targetPlaceholder="https://..."
          />
          <FormError id={createErrors.errorId} message={createErrors.message} />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => setShowCreate(false)} disabled={saving}>Cancel</Button>
            <Button type="submit" disabled={saving}>Create</Button>
          </div>
        </form>
      </Dialog>

      {/* Edit Dialog */}
      <Dialog open={!!editTarget} onClose={() => setEditTarget(null)} dismissible={!saving} title="Edit API">
        <form className="space-y-4" onSubmit={handleEditSave} noValidate>
          <ApiFormFields
            form={editForm}
            setForm={setEditForm}
            orgOptions={orgs}
            showOrg={role === "global_admin"}
            errors={editErrors}
          />
          <FormError id={editErrors.errorId} message={editErrors.message} />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => setEditTarget(null)} disabled={saving}>Cancel</Button>
            <Button type="submit" disabled={saving}>Save</Button>
          </div>
        </form>
      </Dialog>
    </div>
    </RoleGate>
  );
}
