// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
"use client";

import { useCallback, useState } from "react";
import {
  archiveOrg,
  createOrg,
  getOrgs,
  unarchiveOrg,
  updateOrg,
  type Org,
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
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  VisuallyHidden,
  useFormError,
} from "@/components/ui";
import { Plus, Pencil, Archive } from "lucide-react";
import ErrorBanner from "@/components/ErrorBanner";
import RoleGate from "@/components/RoleGate";
import { useAsyncData } from "@/lib/useAsyncData";
import { getErrorMessage } from "@/lib/page-utils";

export default function OrgsPage() {
  const fetchOrgs = useCallback(async () => (await getOrgs()).items, []);
  const { data, error: loadError, loading, reload } = useAsyncData(fetchOrgs);
  const items = data ?? [];
  const [actionError, setActionError] = useState("");

  // Create form
  const [createName, setCreateName] = useState("");
  const [creating, setCreating] = useState(false);
  const createErrors = useFormError();

  // Edit modal
  const [editTarget, setEditTarget] = useState<Org | null>(null);
  const [editName, setEditName] = useState("");
  const [editing, setEditing] = useState(false);
  const editErrors = useFormError();

  const retry = () => {
    setActionError("");
    void reload();
  };

  const handleCreate = async (event: React.FormEvent) => {
    event.preventDefault();
    if (createName.trim().length < 2) {
      createErrors.fail("Name must be at least 2 characters", "name");
      return;
    }
    setCreating(true);
    createErrors.clear();
    try {
      await createOrg({ name: createName.trim() });
      setCreateName("");
      await reload();
    } catch (err) {
      createErrors.fail(getErrorMessage(err, "Failed to create organization"));
    } finally {
      setCreating(false);
    }
  };

  const handleEditOpen = (org: Org) => {
    editErrors.clear();
    setEditTarget(org);
    setEditName(org.name);
  };

  const handleEditSave = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!editTarget) return;
    if (editName.trim().length < 2) {
      editErrors.fail("Name must be at least 2 characters", "name");
      return;
    }
    setEditing(true);
    editErrors.clear();
    try {
      await updateOrg(editTarget.id, { name: editName.trim() });
      setEditTarget(null);
      await reload();
    } catch (err) {
      editErrors.fail(getErrorMessage(err, "Failed to update organization"));
    } finally {
      setEditing(false);
    }
  };

  const handleUnarchive = async (id: number) => {
    setActionError("");
    try {
      await unarchiveOrg(id);
      await reload();
    } catch (err) {
      setActionError(getErrorMessage(err, "Failed to unarchive organization"));
    }
  };

  const handleArchive = async (id: number) => {
    if (!confirm("Archive this organisation?")) return;
    setActionError("");
    try {
      await archiveOrg(id);
      await reload();
    } catch (err) {
      setActionError(getErrorMessage(err, "Failed to archive organization"));
    }
  };

  const error = actionError || (loadError ? getErrorMessage(loadError, "Failed to load organizations") : "");

  return (
    <RoleGate roles={["global_admin"]}>
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-semibold">Organizations</h1>
      </div>

      {error ? <ErrorBanner message={error} onRetry={retry} /> : null}

      {/* Create form */}
      <Card>
        <CardHeader><CardTitle className="text-base">New Organisation</CardTitle></CardHeader>
        <CardContent>
          <form className="space-y-3" onSubmit={handleCreate} noValidate>
            <div className="flex gap-3 items-end">
              <div className="flex-1 space-y-1.5">
                <Label htmlFor={createErrors.fieldId("name")}>Name</Label>
                <Input
                  id={createErrors.fieldId("name")}
                  value={createName}
                  onChange={(e) => {
                    createErrors.clearField("name");
                    setCreateName(e.target.value);
                  }}
                  placeholder="Organisation name"
                  required
                  minLength={2}
                  autoComplete="off"
                  {...createErrors.describe("name")}
                />
              </div>
              <Button type="submit" disabled={creating}>
                <Plus className="h-4 w-4 mr-1" aria-hidden="true" />
                Create
              </Button>
            </div>
            <FormError id={createErrors.errorId} message={createErrors.message} />
          </form>
        </CardContent>
      </Card>

      {/* Table */}
      <Card>
        <CardContent className="p-0">
          <Table caption="Organisations">
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {loading && (
                <TableRow>
                  <TableCell colSpan={3} className="text-center text-foreground/70 py-8">
                    Loading…
                  </TableCell>
                </TableRow>
              )}
              {!loading && items.length === 0 && (
                <TableRow>
                  <TableCell colSpan={3} className="text-center text-foreground/70 py-8">
                    No organisations found.
                  </TableCell>
                </TableRow>
              )}
              {items.map((org) => (
                <TableRow key={org.id}>
                  <TableCell className="font-medium">{org.name}</TableCell>
                  <TableCell>
                    <Badge variant={org.status_name === "active" ? "success" : "secondary"}>
                      {org.status_name}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-right">
                    <div className="flex justify-end gap-2">
                      <Button variant="outline" size="sm" onClick={() => handleEditOpen(org)}>
                        <Pencil className="h-3.5 w-3.5 mr-1" aria-hidden="true" />
                        Edit<VisuallyHidden> {org.name}</VisuallyHidden>
                      </Button>
                      {org.status_name === "active" ? (
                        <Button variant="destructive" size="sm" onClick={() => handleArchive(org.id)}>
                          <Archive className="h-3.5 w-3.5 mr-1" aria-hidden="true" />
                          Archive<VisuallyHidden> {org.name}</VisuallyHidden>
                        </Button>
                      ) : (
                        <Button variant="outline" size="sm" onClick={() => handleUnarchive(org.id)}>
                          Unarchive<VisuallyHidden> {org.name}</VisuallyHidden>
                        </Button>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      {/* Edit Dialog */}
      <Dialog
        open={!!editTarget}
        onClose={() => setEditTarget(null)}
        dismissible={!editing}
        title="Edit Organisation"
      >
        <form className="space-y-4" onSubmit={handleEditSave} noValidate>
          <div className="space-y-1.5">
            <Label htmlFor={editErrors.fieldId("name")}>Name</Label>
            <Input
              id={editErrors.fieldId("name")}
              value={editName}
              onChange={(e) => {
                editErrors.clearField("name");
                setEditName(e.target.value);
              }}
              required
              minLength={2}
              autoComplete="off"
              {...editErrors.describe("name")}
            />
          </div>
          <FormError id={editErrors.errorId} message={editErrors.message} />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => setEditTarget(null)} disabled={editing}>
              Cancel
            </Button>
            <Button type="submit" disabled={editing}>
              Save
            </Button>
          </div>
        </form>
      </Dialog>
    </div>
    </RoleGate>
  );
}
