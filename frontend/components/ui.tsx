// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
"use client";

import * as React from "react";
import { Eye, EyeOff } from "lucide-react";
import { cn } from "@/lib/utils";

// Button
export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: "default" | "destructive" | "outline" | "secondary" | "ghost";
  size?: "default" | "sm" | "lg" | "icon";
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant = "default", size = "default", ...props }, ref) => {
    return (
      <button
        ref={ref}
        className={cn(
          "inline-flex items-center justify-center rounded-md text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 disabled:pointer-events-none",
          {
            default:
              "btn-primary bg-primary text-primary-foreground hover:bg-primary-hover hover:text-primary-foreground font-semibold",
            // --danger is red-600: white text is 4.8:1 (the old red-500 was 3.6:1).
            destructive:
              "btn-danger bg-danger text-danger-foreground hover:bg-danger-hover hover:text-danger-foreground",
            outline:
              "border border-border bg-transparent hover:bg-accent hover:text-foreground",
            secondary:
              "bg-secondary text-secondary-foreground hover:bg-accent",
            ghost: "hover:bg-accent hover:text-foreground",
          }[variant],
          {
            default: "h-9 px-4 py-2",
            sm: "h-7 px-3 text-xs",
            lg: "h-11 px-8",
            icon: "h-9 w-9",
          }[size],
          className
        )}
        {...props}
      />
    );
  }
);
Button.displayName = "Button";

// Input
export interface InputProps extends React.InputHTMLAttributes<HTMLInputElement> {}

export const Input = React.forwardRef<HTMLInputElement, InputProps>(
  ({ className, type, ...props }, ref) => (
    <input
      type={type}
      ref={ref}
      className={cn(
        "flex h-9 w-full rounded-md border border-border bg-input px-3 py-1 text-sm shadow-sm transition-colors placeholder:text-foreground/70 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50",
        className
      )}
      {...props}
    />
  )
);
Input.displayName = "Input";

// Label
export const Label = React.forwardRef<
  HTMLLabelElement,
  React.LabelHTMLAttributes<HTMLLabelElement>
>(({ className, ...props }, ref) => (
  <label
    ref={ref}
    className={cn("text-sm font-medium text-foreground/70", className)}
    {...props}
  />
));
Label.displayName = "Label";

// Select
export interface SelectNativeProps extends React.SelectHTMLAttributes<HTMLSelectElement> {}

export const SelectNative = React.forwardRef<HTMLSelectElement, SelectNativeProps>(
  ({ className, ...props }, ref) => (
    <select
      ref={ref}
      className={cn(
        "flex h-9 w-full rounded-md border border-border bg-input px-3 py-1 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50",
        className
      )}
      {...props}
    />
  )
);
SelectNative.displayName = "SelectNative";

// Badge
export interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement> {
  variant?: "default" | "secondary" | "destructive" | "success";
}

export function Badge({ className, variant = "default", ...props }: BadgeProps) {
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold transition-colors",
        {
          default: "bg-primary/20 text-primary border border-primary/30",
          secondary: "bg-secondary text-secondary-foreground",
          destructive: "bg-destructive/15 text-destructive border border-destructive/30",
          success: "bg-success/15 text-success border border-success/30",
        }[variant],
        className
      )}
      {...props}
    />
  );
}

// Card
export function Card({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn("rounded-lg border border-border bg-card text-card-foreground shadow-sm", className)}
      {...props}
    />
  );
}

export function CardHeader({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("flex flex-col space-y-1.5 p-6 pb-4", className)} {...props} />;
}

export function CardTitle({ className, ...props }: React.HTMLAttributes<HTMLHeadingElement>) {
  return <h3 className={cn("text-lg font-semibold leading-none tracking-tight", className)} {...props} />;
}

export function CardContent({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("p-6 pt-0", className)} {...props} />;
}

// Visually hidden text: in the accessibility tree, not on screen.
export function VisuallyHidden({ children }: { children: React.ReactNode }) {
  return <span className="visually-hidden">{children}</span>;
}

// Table
export interface TableProps extends React.TableHTMLAttributes<HTMLTableElement> {
  /** Accessible name of the table and of its scroll region. */
  caption: React.ReactNode;
  /** Keep the caption for assistive tech only (the page already has a visible heading). */
  captionHidden?: boolean;
}

export function Table({ className, caption, captionHidden = true, children, ...props }: TableProps) {
  const captionId = React.useId();
  return (
    // Focusable, named scroll region so keyboard users can scroll wide tables.
    <div
      role="region"
      tabIndex={0}
      aria-labelledby={captionId}
      className="relative w-full overflow-auto rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <table className={cn("w-full text-sm", className)} {...props}>
        <caption
          id={captionId}
          className={captionHidden ? "visually-hidden" : "px-4 py-2 text-left text-sm font-semibold"}
        >
          {caption}
        </caption>
        {children}
      </table>
    </div>
  );
}

export function TableHeader({ ...props }: React.HTMLAttributes<HTMLTableSectionElement>) {
  return <thead {...props} />;
}

export function TableBody({ ...props }: React.HTMLAttributes<HTMLTableSectionElement>) {
  return <tbody {...props} />;
}

export function TableRow({ className, ...props }: React.HTMLAttributes<HTMLTableRowElement>) {
  return (
    <tr
      className={cn(
        "border-b border-border transition-colors hover:bg-muted/30 data-[state=selected]:bg-muted",
        className
      )}
      {...props}
    />
  );
}

export function TableHead({ className, scope = "col", ...props }: React.ThHTMLAttributes<HTMLTableCellElement>) {
  return (
    <th
      scope={scope}
      className={cn(
        "h-10 px-4 text-left align-middle font-medium text-foreground/70 [&:has([role=checkbox])]:pr-0",
        className
      )}
      {...props}
    />
  );
}

export function TableCell({ className, ...props }: React.TdHTMLAttributes<HTMLTableCellElement>) {
  return (
    <td
      className={cn("px-4 py-2.5 align-middle [&:has([role=checkbox])]:pr-0", className)}
      {...props}
    />
  );
}

// Dialog: native <dialog> opened with showModal(). The browser makes the rest
// of the page inert, closes on Esc and returns focus to the opener on close.
export function Dialog({
  open,
  onClose,
  title,
  children,
  dismissible = true,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: React.ReactNode;
  /** False while a save is in flight: Esc, backdrop and ✕ are ignored. */
  dismissible?: boolean;
}) {
  const dialogRef = React.useRef<HTMLDialogElement>(null);
  const titleId = React.useId();

  // Keep the latest onClose without re-running effects when its identity
  // changes (parents pass an inline arrow, which changes on every keystroke).
  const onCloseRef = React.useRef(onClose);
  const openRef = React.useRef(open);
  const dismissibleRef = React.useRef(dismissible);
  React.useEffect(() => {
    onCloseRef.current = onClose;
    openRef.current = open;
    dismissibleRef.current = dismissible;
  });
  const requestClose = () => {
    if (dismissibleRef.current) onCloseRef.current();
  };

  React.useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  // Close the dialog if this component unmounts while it is open.
  React.useEffect(() => {
    const dialog = dialogRef.current;
    return () => {
      // The queued "close" event must not call back into an unmounted parent.
      openRef.current = false;
      if (dialog?.open) dialog.close();
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      // Esc fires "cancel" first; keep the dialog open while not dismissible.
      onCancel={(event) => {
        if (!dismissibleRef.current) event.preventDefault();
      }}
      // Fires for Esc and for dialog.close(); only tell the parent when it
      // still thinks the dialog is open and it was not reopened since.
      onClose={() => {
        const dialog = dialogRef.current;
        if (!openRef.current || !dialog || dialog.open) return;
        // Chrome may skip "cancel" on repeated Esc; reopen while a save runs.
        if (!dismissibleRef.current) dialog.showModal();
        else onCloseRef.current();
      }}
      // A press on the ::backdrop targets the <dialog> itself. Check the
      // position too, so a press on the dialog's own border doesn't close it.
      onMouseDown={(event) => {
        if (event.target !== event.currentTarget) return;
        const box = event.currentTarget.getBoundingClientRect();
        const inside =
          event.clientX >= box.left && event.clientX <= box.right &&
          event.clientY >= box.top && event.clientY <= box.bottom;
        if (!inside) requestClose();
      }}
      className="mx-auto mb-auto mt-10 w-[calc(100%-2rem)] max-w-2xl rounded-lg border border-border bg-card p-0 text-foreground shadow-xl backdrop:bg-black/70"
    >
      {open ? (
        <div>
          <div className="flex items-center justify-between border-b border-border px-6 py-4">
            <h2 id={titleId} className="text-lg font-semibold">
              {title}
            </h2>
            <button
              type="button"
              onClick={requestClose}
              disabled={!dismissible}
              className="inline-flex h-8 w-8 items-center justify-center rounded-md text-foreground/70 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              aria-label="Close"
            >
              <span aria-hidden="true">✕</span>
            </button>
          </div>
          <div className="p-6">{children}</div>
        </div>
      ) : null}
    </dialog>
  );
}

// Form error: announced as an alert and referenced by aria-describedby on the
// fields in error.
export function FormError({ id, message }: { id: string; message: string | null | undefined }) {
  if (!message) return null;
  return (
    <p
      id={id}
      role="alert"
      className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
    >
      {message}
    </p>
  );
}

/**
 * Error state for a form: one message, optionally tied to one field.
 * `fieldId(name)` gives a stable id for label/field pairing, `describe(name)`
 * gives the aria-invalid/aria-describedby props, and `fail()` moves focus to
 * the field in error.
 */
export function useFormError() {
  const baseId = React.useId();
  const [error, setError] = React.useState<{ message: string; field?: string } | null>(null);
  const errorId = `${baseId}-error`;
  const fieldId = React.useCallback((field: string) => `${baseId}-${field}`, [baseId]);

  const fail = React.useCallback(
    (message: string, field?: string) => {
      setError({ message, field });
      if (field) document.getElementById(fieldId(field))?.focus();
    },
    [fieldId]
  );
  const clear = React.useCallback(() => setError(null), []);
  // Clear an error as soon as the user edits the field it belongs to.
  const clearField = React.useCallback(
    (field: string) => setError((current) => (current?.field === field ? null : current)),
    []
  );
  const describe = (field: string): { "aria-invalid"?: true; "aria-describedby"?: string } =>
    error?.field === field
      ? { "aria-invalid": true, "aria-describedby": errorId }
      : {};

  return { message: error?.message ?? null, errorId, fieldId, fail, clear, clearField, describe };
}

// Password input with a show/hide toggle.
export const PasswordInput = React.forwardRef<HTMLInputElement, Omit<InputProps, "type">>(
  ({ className, id, ...props }, ref) => {
    const [visible, setVisible] = React.useState(false);
    const fallbackId = React.useId();
    const inputId = id ?? fallbackId;
    return (
      <div className="relative">
        <Input
          ref={ref}
          id={inputId}
          type={visible ? "text" : "password"}
          spellCheck={false}
          autoCapitalize="none"
          autoCorrect="off"
          className={cn("pr-10", className)}
          {...props}
        />
        <button
          type="button"
          aria-controls={inputId}
          aria-pressed={visible}
          aria-label="Show password"
          onClick={() => setVisible((v) => !v)}
          className="absolute right-0 top-0 inline-flex h-9 w-9 items-center justify-center rounded-md text-foreground/70 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {visible ? <EyeOff className="h-4 w-4" aria-hidden="true" /> : <Eye className="h-4 w-4" aria-hidden="true" />}
        </button>
      </div>
    );
  }
);
PasswordInput.displayName = "PasswordInput";

// Tabs (WAI-ARIA tabs pattern, automatic activation, arrow-key navigation).
// Pair with <TabPanel idBase={...} activeTab={...}> using the same idBase.
const tabId = (idBase: string, id: string) => `${idBase}-tab-${id}`;
const panelId = (idBase: string) => `${idBase}-panel`;

export function Tabs({
  tabs,
  activeTab,
  onTabChange,
  idBase,
  label,
}: {
  tabs: { id: string; label: string }[];
  activeTab: string;
  onTabChange: (id: string) => void;
  idBase: string;
  label: string;
}) {

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const index = tabs.findIndex((tab) => tab.id === activeTab);
    let next = -1;
    if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
    else if (event.key === "ArrowLeft") next = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = tabs.length - 1;
    if (next < 0) return;
    event.preventDefault();
    onTabChange(tabs[next].id);
    document.getElementById(tabId(idBase, tabs[next].id))?.focus();
  };

  return (
    <div
      role="tablist"
      aria-label={label}
      onKeyDown={handleKeyDown}
      className="flex gap-1 rounded-md bg-muted p-1 w-fit"
    >
      {tabs.map((tab) => {
        const selected = tab.id === activeTab;
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            id={tabId(idBase, tab.id)}
            aria-selected={selected}
            aria-controls={panelId(idBase)}
            tabIndex={selected ? 0 : -1}
            onClick={() => onTabChange(tab.id)}
            className={cn(
              "rounded px-4 py-1.5 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              selected ? "bg-card text-foreground shadow" : "text-foreground/70 hover:text-foreground"
            )}
          >
            {tab.label}
          </button>
        );
      })}
    </div>
  );
}

export function TabPanel({
  idBase,
  activeTab,
  className,
  children,
}: {
  idBase: string;
  activeTab: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div
      role="tabpanel"
      id={panelId(idBase)}
      aria-labelledby={tabId(idBase, activeTab)}
      className={className}
    >
      {children}
    </div>
  );
}
