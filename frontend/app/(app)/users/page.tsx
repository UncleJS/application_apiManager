// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
"use client";

import { Fragment, useCallback, useState } from "react";
import {
  archiveUser, createUser, getOrgs, getLookups, getUsers, unarchiveUser, updateUser,
  type User,
} from "@/lib/api";
import {
  Badge, Button, Card, CardContent,
  Dialog, FormError, Input, Label, PasswordInput, SelectNative,
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
  VisuallyHidden, useFormError,
} from "@/components/ui";
import PermissionsEditor from "@/components/PermissionsEditor";
import WindowsEditor from "@/components/WindowsEditor";
import { useAuth } from "@/lib/auth-context";
import { useAsyncData } from "@/lib/useAsyncData";
import { normalizeRole } from "@/lib/utils";
import { Plus, Pencil, Archive, ChevronDown, ChevronUp } from "lucide-react";
import ErrorBanner from "@/components/ErrorBanner";
import RoleGate from "@/components/RoleGate";
import { getErrorMessage } from "@/lib/page-utils";

type DetailTab = "permissions" | "windows";

export default function UsersPage() {
  const { user: me } = useAuth();
  const role = normalizeRole(me?.role ?? me?.role_name ?? "");
  const orgId = me?.organization_id ?? 0;

  const fetchPage = useCallback(async () => {
    const [ud, od, ld] = await Promise.all([getUsers(), getOrgs(), getLookups()]);
    const users = role === "global_admin" ? ud.items : ud.items.filter((u) => Number(u.organization_id) === Number(orgId));
    return { users, orgs: od.items, roles: ld.roles, statuses: ld.userStatuses };
  }, [orgId, role]);
  const { data, error: loadError, loading, reload } = useAsyncData(fetchPage);
  const users = data?.users ?? [];
  const orgs = data?.orgs ?? [];
  const roles = data?.roles ?? [];
  const statuses = data?.statuses ?? [];

  const [actionError, setActionError] = useState("");

  // Expanded user for sub-editors
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [expandedTab, setExpandedTab] = useState<DetailTab>("permissions");

  // Create modal
  const [showCreate, setShowCreate] = useState(false);
  const [createForm, setCreateForm] = useState({
    username: "", password: "", organizationId: 0, roleId: 0,
  });
  const createErrors = useFormError();

  // Edit modal
  const [editTarget, setEditTarget] = useState<User | null>(null);
  const [editForm, setEditForm] = useState({
    username: "", password: "", organizationId: 0, roleId: 0, statusId: 0,
  });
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

  const setCreateField = <K extends keyof typeof createForm>(key: K, value: (typeof createForm)[K]) => {
    createErrors.clearField(key);
    setCreateForm((f) => ({ ...f, [key]: value }));
  };
  const setEditField = <K extends keyof typeof editForm>(key: K, value: (typeof editForm)[K]) => {
    editErrors.clearField(key);
    setEditForm((f) => ({ ...f, [key]: value }));
  };

  const handleCreate = async (event: React.FormEvent) => {
    event.preventDefault();
    if (createForm.username.trim().length < 2) {
      createErrors.fail("Username must be at least 2 characters", "username");
      return;
    }
    if (createForm.password.length < 12) {
      createErrors.fail("Password must be at least 12 characters", "password");
      return;
    }
    setSaving(true);
    createErrors.clear();
    try {
      await createUser({
        username: createForm.username,
        password: createForm.password,
        organizationId: createForm.organizationId || defaultOrgId,
        roleId: createForm.roleId || (roles[0]?.id ?? 0),
      });
      setShowCreate(false);
      setCreateForm({ username: "", password: "", organizationId: 0, roleId: 0 });
      await reload();
    } catch (err) {
      createErrors.fail(getErrorMessage(err, "Failed to create user"));
    } finally {
      setSaving(false);
    }
  };

  const handleEditOpen = (u: User) => {
    editErrors.clear();
    setEditTarget(u);
    setEditForm({
      username: u.username,
      password: "",
      organizationId: u.organization_id,
      roleId: u.role_id ?? roles.find((r) => r.name === u.role_name)?.id ?? 0,
      statusId: u.status_id ?? 0,
    });
  };

  const handleEditSave = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!editTarget) return;
    if (editForm.username.trim().length < 2) {
      editErrors.fail("Username must be at least 2 characters", "username");
      return;
    }
    if (editForm.password && editForm.password.length < 12) {
      editErrors.fail("Password must be at least 12 characters", "password");
      return;
    }
    setSaving(true);
    editErrors.clear();
    try {
      const payload: Record<string, unknown> = {
        username: editForm.username,
        roleId: editForm.roleId,
        statusId: editForm.statusId,
      };
      if (role === "global_admin") {
        payload.organizationId = editForm.organizationId;
      }
      if (editForm.password) payload.password = editForm.password;
      await updateUser(editTarget.id, payload as Parameters<typeof updateUser>[1]);
      setEditTarget(null);
      await reload();
    } catch (err) {
      editErrors.fail(getErrorMessage(err, "Failed to update user"));
    } finally {
      setSaving(false);
    }
  };

  const handleUnarchive = async (id: number) => {
    setActionError("");
    try {
      await unarchiveUser(id);
      await reload();
    } catch (err) {
      setActionError(getErrorMessage(err, "Failed to unarchive user"));
    }
  };

  const handleArchive = async (id: number) => {
    if (!confirm("Archive this user?")) return;
    setActionError("");
    try {
      await archiveUser(id);
      await reload();
    } catch (err) {
      setActionError(getErrorMessage(err, "Failed to archive user"));
    }
  };

  const toggleExpand = (id: number, tab: DetailTab) => {
    if (expandedId === id && expandedTab === tab) {
      setExpandedId(null);
    } else {
      setExpandedId(id);
      setExpandedTab(tab);
    }
  };

  const error = actionError || (loadError ? getErrorMessage(loadError, "Failed to load users") : "");
  const canManage = role === "global_admin" || role === "org_admin";

  return (
    <RoleGate roles={["global_admin", "org_admin"]}>
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-semibold">Users</h1>
        {canManage && (
          <Button onClick={openCreate}>
            <Plus className="h-4 w-4 mr-1" aria-hidden="true" /> Add User
          </Button>
        )}
      </div>

      {error ? <ErrorBanner message={error} onRetry={retry} /> : null}

      <Card>
        <CardContent className="p-0">
          <Table caption="Users">
            <TableHeader>
              <TableRow>
                <TableHead>Username</TableHead>
                <TableHead>Organisation</TableHead>
                <TableHead>Role</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {loading && (
                <TableRow><TableCell colSpan={5} className="text-center py-8 text-foreground/70">Loading…</TableCell></TableRow>
              )}
              {!loading && users.length === 0 && (
                <TableRow><TableCell colSpan={5} className="text-center py-8 text-foreground/70">No users found.</TableCell></TableRow>
              )}
              {users.map((u) => {
                const detailsId = `user-${u.id}-details`;
                const isOpen = (tab: DetailTab) => expandedId === u.id && expandedTab === tab;
                const expander = (tab: DetailTab, label: string) => (
                  <Button
                    variant="ghost" size="sm"
                    className={isOpen(tab) ? "text-primary" : "text-foreground/70"}
                    onClick={() => toggleExpand(u.id, tab)}
                    aria-expanded={isOpen(tab)}
                    aria-controls={detailsId}
                  >
                    {label}<VisuallyHidden> for {u.username}</VisuallyHidden>
                    {isOpen(tab) ? <ChevronUp className="h-3.5 w-3.5 ml-1" aria-hidden="true" /> : <ChevronDown className="h-3.5 w-3.5 ml-1" aria-hidden="true" />}
                  </Button>
                );
                return (
                <Fragment key={u.id}>
                  <TableRow>
                    <TableCell className="font-medium">{u.username}</TableCell>
                    <TableCell>{u.organization_name}</TableCell>
                    <TableCell>
                      <Badge variant="secondary">{u.role_name}</Badge>
                    </TableCell>
                    <TableCell>
                      <Badge variant={u.status_name === "active" ? "success" : "destructive"}>
                        {u.status_name}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      <div className="flex justify-end gap-1 flex-wrap">
                        <Button variant="outline" size="sm" onClick={() => handleEditOpen(u)}>
                          <Pencil className="h-3.5 w-3.5 mr-1" aria-hidden="true" />Edit<VisuallyHidden> {u.username}</VisuallyHidden>
                        </Button>
                        {expander("permissions", "Perms")}
                        {expander("windows", "Windows")}
                        {canManage && (
                          u.status_name === "active" ? (
                            <Button variant="destructive" size="sm" onClick={() => handleArchive(u.id)}>
                              <Archive className="h-3.5 w-3.5 mr-1" aria-hidden="true" />Archive<VisuallyHidden> {u.username}</VisuallyHidden>
                            </Button>
                          ) : (
                            <Button variant="outline" size="sm" onClick={() => handleUnarchive(u.id)}>
                              Unarchive<VisuallyHidden> {u.username}</VisuallyHidden>
                            </Button>
                          )
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                  {expandedId === u.id && (
                    <TableRow id={detailsId}>
                      <TableCell colSpan={5} className="bg-muted/20 p-4">
                        {expandedTab === "permissions" && (
                          <PermissionsEditor userId={u.id} organizationId={u.organization_id} />
                        )}
                        {expandedTab === "windows" && (
                          <WindowsEditor subjectType="user" subjectId={u.id} subjectName={u.username} />
                        )}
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
      <Dialog open={showCreate} onClose={() => setShowCreate(false)} dismissible={!saving} title="Add User">
        <form className="space-y-4" onSubmit={handleCreate} noValidate>
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <Label htmlFor={createErrors.fieldId("username")}>Username</Label>
              <Input
                id={createErrors.fieldId("username")}
                value={createForm.username}
                onChange={(e) => setCreateField("username", e.target.value)}
                required
                minLength={2}
                autoComplete="off"
                spellCheck={false}
                autoCapitalize="none"
                {...createErrors.describe("username")}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={createErrors.fieldId("password")}>Password</Label>
              <PasswordInput
                id={createErrors.fieldId("password")}
                value={createForm.password}
                onChange={(e) => setCreateField("password", e.target.value)}
                autoComplete="new-password"
                required
                minLength={12}
                aria-describedby={createErrors.describe("password")["aria-describedby"] ?? `${createErrors.fieldId("password")}-hint`}
                aria-invalid={createErrors.describe("password")["aria-invalid"]}
              />
              <p id={`${createErrors.fieldId("password")}-hint`} className="text-xs text-foreground/70">At least 12 characters.</p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={createErrors.fieldId("organizationId")}>Organisation</Label>
              <SelectNative
                id={createErrors.fieldId("organizationId")}
                value={createForm.organizationId || defaultOrgId}
                onChange={(e) => setCreateField("organizationId", Number(e.target.value))}
              >
                {visibleOrgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
              </SelectNative>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={createErrors.fieldId("roleId")}>Role</Label>
              <SelectNative
                id={createErrors.fieldId("roleId")}
                value={createForm.roleId || (roles[0]?.id ?? 0)}
                onChange={(e) => setCreateField("roleId", Number(e.target.value))}
              >
                {roles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
              </SelectNative>
            </div>
          </div>
          <FormError id={createErrors.errorId} message={createErrors.message} />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => setShowCreate(false)} disabled={saving}>Cancel</Button>
            <Button type="submit" disabled={saving}>Create</Button>
          </div>
        </form>
      </Dialog>

      {/* Edit Dialog */}
      <Dialog open={!!editTarget} onClose={() => setEditTarget(null)} dismissible={!saving} title="Edit User">
        <form className="space-y-4" onSubmit={handleEditSave} noValidate>
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <Label htmlFor={editErrors.fieldId("username")}>Username</Label>
              <Input
                id={editErrors.fieldId("username")}
                value={editForm.username}
                onChange={(e) => setEditField("username", e.target.value)}
                required
                minLength={2}
                autoComplete="off"
                spellCheck={false}
                autoCapitalize="none"
                {...editErrors.describe("username")}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={editErrors.fieldId("password")}>New Password (leave blank to keep)</Label>
              <PasswordInput
                id={editErrors.fieldId("password")}
                value={editForm.password}
                onChange={(e) => setEditField("password", e.target.value)}
                autoComplete="new-password"
                minLength={12}
                {...editErrors.describe("password")}
              />
            </div>
            {role === "global_admin" && (
              <div className="space-y-1.5">
                <Label htmlFor={editErrors.fieldId("organizationId")}>Organisation</Label>
                <SelectNative
                  id={editErrors.fieldId("organizationId")}
                  value={editForm.organizationId}
                  onChange={(e) => setEditField("organizationId", Number(e.target.value))}
                >
                  {orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
                </SelectNative>
              </div>
            )}
            <div className="space-y-1.5">
              <Label htmlFor={editErrors.fieldId("roleId")}>Role</Label>
              <SelectNative
                id={editErrors.fieldId("roleId")}
                value={editForm.roleId}
                onChange={(e) => setEditField("roleId", Number(e.target.value))}
              >
                {roles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
              </SelectNative>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={editErrors.fieldId("statusId")}>Status</Label>
              <SelectNative
                id={editErrors.fieldId("statusId")}
                value={editForm.statusId}
                onChange={(e) => setEditField("statusId", Number(e.target.value))}
              >
                {statuses.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </SelectNative>
            </div>
          </div>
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
