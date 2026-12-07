// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
"use client";

import { useCallback, useId, useState } from "react";
import { archiveWindow, createWindow, getWindows, unarchiveWindow } from "@/lib/api";
import TimeSelector from "@/components/TimeSelector";
import { Button, SelectNative, Table, TableBody, TableCell, TableHead, TableHeader, TableRow, VisuallyHidden } from "@/components/ui";
import { useAsyncData } from "@/lib/useAsyncData";
import { Trash2 } from "lucide-react";

/**
 * Access windows are evaluated by the backend in one fixed zone
 * (ACCESS_WINDOW_TZ, default Africa/Johannesburg), not the viewer's zone, so the
 * editor shows and takes wall-clock times in that zone and says so. The zone
 * comes from the windows response (`timeZone`) when the backend sends it, and
 * falls back to the default otherwise.
 */
export const ACCESS_WINDOW_TZ_DEFAULT = "Africa/Johannesburg";

const DAY_OPTIONS = [
  { value: 1, label: "Monday" },
  { value: 2, label: "Tuesday" },
  { value: 3, label: "Wednesday" },
  { value: 4, label: "Thursday" },
  { value: 5, label: "Friday" },
  { value: 6, label: "Saturday" },
  { value: 7, label: "Sunday" },
];

interface Props {
  subjectType: "user" | "api";
  subjectId: number;
  /** Shown in the table caption, e.g. the user or API name. */
  subjectName?: string;
}

export default function WindowsEditor({ subjectType, subjectId, subjectName }: Props) {
  const fetchWindows = useCallback(
    async () => getWindows(subjectType, subjectId),
    [subjectId, subjectType]
  );
  const { data, error: loadError, loading, reload } = useAsyncData(fetchWindows);
  const items = data?.items ?? [];
  const timeZone = data?.timeZone || ACCESS_WINDOW_TZ_DEFAULT;

  const [day, setDay] = useState(1);
  const [start, setStart] = useState("08:00:00");
  const [end, setEnd] = useState("17:00:00");
  const [adding, setAdding] = useState(false);
  const [actionError, setActionError] = useState("");
  const idBase = useId();

  const handleAdd = async (event: React.FormEvent) => {
    event.preventDefault();
    setAdding(true);
    setActionError("");
    try {
      await createWindow({ subjectType, subjectId, dayOfWeek: day, startTime: start, endTime: end });
      await reload();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to add window");
    } finally {
      setAdding(false);
    }
  };

  const handleUnarchive = async (id: number) => {
    setActionError("");
    try {
      await unarchiveWindow(id);
      await reload();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to unarchive window");
    }
  };

  const handleArchive = async (id: number) => {
    setActionError("");
    try {
      await archiveWindow(id);
      await reload();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to archive window");
    }
  };

  const error =
    actionError || (loadError ? (loadError instanceof Error ? loadError.message : "Failed to load windows") : "");
  const dayLabel = (value: number) => DAY_OPTIONS.find((d) => d.value === value)?.label ?? "day";

  return (
    <div className="space-y-4">
      <div className="space-y-1">
        <h3 className="text-sm font-semibold text-foreground">Access Windows</h3>
        <p id={`${idBase}-tz`} className="text-xs text-foreground/70">
          Days and times are in <span className="font-mono">{timeZone}</span> (the access window time zone), not your local time.
        </p>
      </div>

      <form className="flex flex-wrap gap-3 items-end" onSubmit={handleAdd} aria-describedby={`${idBase}-tz`}>
        <div className="space-y-1">
          <label htmlFor={`${idBase}-day`} className="text-xs text-foreground/70">Day</label>
          <SelectNative
            id={`${idBase}-day`}
            value={day}
            onChange={(e) => setDay(Number(e.target.value))}
            className="w-32"
          >
            {DAY_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </SelectNative>
        </div>
        <div className="space-y-1">
          <label htmlFor={`${idBase}-start`} className="text-xs text-foreground/70">Start <VisuallyHidden>({timeZone})</VisuallyHidden></label>
          <TimeSelector id={`${idBase}-start`} value={start} onChange={setStart} className="w-24" />
        </div>
        <div className="space-y-1">
          <label htmlFor={`${idBase}-end`} className="text-xs text-foreground/70">End <VisuallyHidden>({timeZone})</VisuallyHidden></label>
          <TimeSelector id={`${idBase}-end`} value={end} onChange={setEnd} className="w-24" />
        </div>
        <Button type="submit" disabled={adding} size="sm">
          Add window
        </Button>
      </form>

      {loading && <p className="text-sm text-foreground/70">Loading windows…</p>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}

      {!loading && items.length === 0 ? (
        <p className="text-sm text-foreground/70">No windows configured.</p>
      ) : (
        <Table caption={`${subjectName ? `Access windows for ${subjectName}` : "Access windows"} (${timeZone})`}>
          <TableHeader>
            <TableRow>
              <TableHead>Day</TableHead>
              <TableHead>Start ({timeZone})</TableHead>
              <TableHead>End ({timeZone})</TableHead>
              <TableHead>Status</TableHead>
              <TableHead><VisuallyHidden>Actions</VisuallyHidden></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {items.map((w) => (
              <TableRow key={w.id}>
                <TableCell>{dayLabel(w.day_of_week)}</TableCell>
                <TableCell className="font-mono">{w.start_time}</TableCell>
                <TableCell className="font-mono">{w.end_time}</TableCell>
                <TableCell>
                  <span className={w.is_active ? "text-primary text-xs" : "text-foreground/70 text-xs"}>
                    {w.is_active ? "Active" : "Archived"}
                  </span>
                </TableCell>
                <TableCell>
                  {w.is_active ? (
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={() => handleArchive(w.id)}
                      className="h-7 w-7 text-foreground/70 hover:text-destructive"
                      aria-label={`Archive window ${dayLabel(w.day_of_week)} ${w.start_time} to ${w.end_time}`}
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    </Button>
                  ) : (
                    <Button variant="outline" size="sm" onClick={() => handleUnarchive(w.id)}>
                      Unarchive<VisuallyHidden> window {dayLabel(w.day_of_week)} {w.start_time} to {w.end_time}</VisuallyHidden>
                    </Button>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  );
}
