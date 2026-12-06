// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
"use client";

import { SelectNative } from "@/components/ui";

const TIMES = Array.from({ length: 24 * 12 }, (_, i) => {
  const totalMinutes = i * 5;
  const hh = String(Math.floor(totalMinutes / 60)).padStart(2, "0");
  const mm = String(totalMinutes % 60).padStart(2, "0");
  return `${hh}:${mm}:00`;
});

type Props = Omit<React.SelectHTMLAttributes<HTMLSelectElement>, "value" | "onChange" | "children"> & {
  value: string;
  onChange: (value: string) => void;
};

/** 24-hour time picker in 5-minute steps. Forwards id/aria-* so a <label> can name it. */
export default function TimeSelector({ value, onChange, ...props }: Props) {
  return (
    <SelectNative
      {...props}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    >
      {TIMES.map((t) => (
        <option key={t} value={t}>
          {t}
        </option>
      ))}
    </SelectNative>
  );
}
