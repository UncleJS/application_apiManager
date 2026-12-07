// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
/** Cut a string to at most `max` characters without splitting a surrogate pair. */
export function truncateChars(value: string, max: number): string {
  if (value.length <= max) {
    return value;
  }
  const chars = Array.from(value);
  return chars.length <= max ? value : chars.slice(0, max).join("");
}
