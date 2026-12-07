// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
"use client";

import { CalendarDays, ChevronLeft, ChevronRight } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import {
  addDays,
  addMonths,
  comparePlainDates,
  formatPlainDate,
  formatYearMonth,
  isValidDateOnly,
  isoWeekday,
  monthGrid,
  parsePlainDate,
  todayPlainDate,
  type PlainDate,
} from "@/lib/datetime";

interface Props {
  name?: string;
  value?: string;
  onChange?: (value: string) => void;
  className?: string;
  placeholder?: string;
  id?: string;
  /** Extra ids for aria-describedby (e.g. a form-level error). */
  "aria-describedby"?: string;
}

export function sanitizeDateOnlyInput(raw: string): string {
  const digits = raw.replace(/\D/g, "").slice(0, 8);

  if (digits.length <= 4) return digits;
  if (digits.length <= 6) return `${digits.slice(0, 4)}-${digits.slice(4)}`;

  return `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6)}`;
}

/** Validation message for a typed value, or "" when it is empty or valid. */
export function dateOnlyError(value: string): string {
  if (!value || isValidDateOnly(value)) return "";
  return "Enter a real date as yyyy-MM-dd.";
}

const WEEKDAYS = [
  { short: "Mo", long: "Monday" },
  { short: "Tu", long: "Tuesday" },
  { short: "We", long: "Wednesday" },
  { short: "Th", long: "Thursday" },
  { short: "Fr", long: "Friday" },
  { short: "Sa", long: "Saturday" },
  { short: "Su", long: "Sunday" },
];

/**
 * A text field for a calendar date ("yyyy-MM-dd", strictly validated) with an
 * optional calendar popup. No native date input: browsers render those in the
 * locale format.
 */
export default function DateOnlyInput({
  name,
  value,
  onChange,
  className,
  placeholder = "yyyy-MM-dd",
  id,
  "aria-describedby": describedBy,
}: Props) {
  const [internal, setInternal] = useState(value ?? "");
  const controlled = value !== undefined;
  const displayValue = controlled ? value : internal;
  // Validate on blur (and once a full value is typed), not on every keystroke.
  const [touched, setTouched] = useState(false);
  const error = touched || displayValue.length === 10 ? dateOnlyError(displayValue) : "";

  const [open, setOpen] = useState(false);
  // The day with keyboard focus in the calendar while it is open.
  const [active, setActive] = useState<PlainDate>(() => todayPlainDate());

  const fallbackId = useId();
  const inputId = id ?? fallbackId;
  const errorId = `${inputId}-error`;
  const hintId = `${inputId}-hint`;
  const popupId = `${inputId}-calendar`;
  const headingId = `${inputId}-calendar-heading`;
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const gridRef = useRef<HTMLTableElement>(null);
  // Focus follows the active day only after opening or a key press in the
  // grid, so the month buttons keep focus when clicked.
  const focusDayRef = useRef(false);

  const commit = (next: string) => {
    if (!controlled) setInternal(next);
    onChange?.(next);
  };

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    commit(sanitizeDateOnlyInput(e.target.value));
  };

  const openCalendar = () => {
    focusDayRef.current = true;
    setActive(parsePlainDate(displayValue) ?? todayPlainDate());
    setOpen(true);
  };

  const closeCalendar = (focusTrigger: boolean) => {
    setOpen(false);
    if (focusTrigger) triggerRef.current?.focus();
  };

  const select = (day: PlainDate) => {
    commit(formatPlainDate(day));
    setTouched(true);
    closeCalendar(true);
  };

  // Move focus to the active day whenever it changes while open.
  useEffect(() => {
    if (!open || !focusDayRef.current) return;
    focusDayRef.current = false;
    gridRef.current
      ?.querySelector<HTMLButtonElement>(`button[data-date="${formatPlainDate(active)}"]`)
      ?.focus();
  }, [open, active]);

  // Close when focus or a press goes outside the field and its popup.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    // Tab or Shift+Tab out of the popup. A null relatedTarget (a press on a
    // non-focusable part of the popup, a re-rendered day button) keeps it open;
    // presses outside are handled above.
    const root = rootRef.current;
    const onFocusOut = (event: FocusEvent) => {
      const next = event.relatedTarget;
      if (next instanceof Node && !root?.contains(next)) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    root?.addEventListener("focusout", onFocusOut);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      root?.removeEventListener("focusout", onFocusOut);
    };
  }, [open]);

  const handleGridKeyDown = (event: React.KeyboardEvent) => {
    let next: PlainDate | null = null;
    switch (event.key) {
      case "ArrowLeft": next = addDays(active, -1); break;
      case "ArrowRight": next = addDays(active, 1); break;
      case "ArrowUp": next = addDays(active, -7); break;
      case "ArrowDown": next = addDays(active, 7); break;
      case "Home": next = addDays(active, 1 - isoWeekday(active)); break;
      case "End": next = addDays(active, 7 - isoWeekday(active)); break;
      case "PageUp": next = addMonths(active, event.shiftKey ? -12 : -1); break;
      case "PageDown": next = addMonths(active, event.shiftKey ? 12 : 1); break;
      default: return;
    }
    event.preventDefault();
    focusDayRef.current = true;
    setActive(next);
  };

  const selected = parsePlainDate(displayValue);
  const today = todayPlainDate();
  const weeks = monthGrid(active.year, active.month);
  const describedByIds = [hintId, error ? errorId : "", describedBy ?? ""].filter(Boolean).join(" ");

  return (
    <div ref={rootRef} className={cn("relative", className)}>
      <input
        id={inputId}
        name={name}
        type="text"
        inputMode="numeric"
        autoComplete="off"
        spellCheck={false}
        placeholder={placeholder}
        pattern="\d{4}-\d{2}-\d{2}"
        maxLength={10}
        value={displayValue}
        onChange={handleChange}
        onBlur={() => setTouched(true)}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedByIds}
        className={cn(
          "flex h-9 w-full rounded-md border border-border bg-input px-3 py-1 pr-10 font-mono text-sm",
          "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
          "placeholder:text-foreground/70",
          error && "border-destructive",
        )}
      />
      <span id={hintId} className="visually-hidden">Format: yyyy-MM-dd</span>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => (open ? closeCalendar(false) : openCalendar())}
        aria-label="Choose date"
        aria-expanded={open}
        aria-controls={popupId}
        className="absolute right-0 top-0 inline-flex h-9 w-9 items-center justify-center rounded-md text-foreground/70 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <CalendarDays className="h-4 w-4" aria-hidden="true" />
      </button>
      {error ? (
        <p id={errorId} className="mt-1 text-xs text-destructive">{error}</p>
      ) : null}

      {open ? (
        <div
          id={popupId}
          role="dialog"
          aria-modal="false"
          aria-labelledby={headingId}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              closeCalendar(true);
            }
          }}
          className="absolute left-0 top-10 z-50 w-64 rounded-md border border-border bg-popover p-3 text-popover-foreground shadow-lg"
        >
          <div className="mb-2 flex items-center justify-between">
            <button
              type="button"
              onClick={() => setActive(addMonths(active, -1))}
              aria-label="Previous month"
              className="inline-flex h-7 w-7 items-center justify-center rounded-md hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ChevronLeft className="h-4 w-4" aria-hidden="true" />
            </button>
            <h2 id={headingId} aria-live="polite" className="font-mono text-sm font-semibold">
              {formatYearMonth(active.year, active.month)}
            </h2>
            <button
              type="button"
              onClick={() => setActive(addMonths(active, 1))}
              aria-label="Next month"
              className="inline-flex h-7 w-7 items-center justify-center rounded-md hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ChevronRight className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
          <table ref={gridRef} role="grid" aria-labelledby={headingId} className="w-full text-center text-xs" onKeyDown={handleGridKeyDown}>
            <thead>
              <tr>
                {WEEKDAYS.map((d) => (
                  <th key={d.short} scope="col" abbr={d.long} className="pb-1 font-medium text-foreground/70">
                    {d.short}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {weeks.map((week) => (
                <tr key={formatPlainDate(week[0])}>
                  {week.map((day) => {
                    const iso = formatPlainDate(day);
                    const isActive = comparePlainDates(day, active) === 0;
                    const isSelected = selected !== null && comparePlainDates(day, selected) === 0;
                    const isToday = comparePlainDates(day, today) === 0;
                    const outside = day.month !== active.month;
                    return (
                      <td key={iso} role="gridcell" aria-selected={isSelected}>
                        <button
                          type="button"
                          data-date={iso}
                          tabIndex={isActive ? 0 : -1}
                          aria-current={isToday ? "date" : undefined}
                          onClick={() => select(day)}
                          className={cn(
                            "h-8 w-8 rounded-md font-mono transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                            outside ? "text-foreground/60" : "text-foreground",
                            isSelected
                              ? "btn-primary bg-primary text-primary-foreground"
                              : "hover:bg-accent",
                            isToday && !isSelected && "border border-primary",
                          )}
                        >
                          {/* Name starts with the visible number (label in name), then the full date. */}
                          {day.day}
                          <span className="visually-hidden">, {iso}{isToday ? ", today" : ""}</span>
                        </button>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  );
}
