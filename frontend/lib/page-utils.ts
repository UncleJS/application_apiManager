// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { RequestError } from "@/lib/api";

/**
 * The server reference to quote to support, or null. Every error that carries
 * a requestId has one; a 5xx without one has none.
 */
export function errorReference(error: unknown): string | null {
  return error instanceof RequestError && error.requestId ? error.requestId : null;
}

/** "<message> Reference: <id>" when the server sent a request id. */
export function withReference(message: string, error: unknown): string {
  const reference = errorReference(error);
  if (!reference) return message;
  const sep = /[.!?]$/.test(message) ? " " : ". ";
  return `${message}${sep}Reference: ${reference}`;
}

export function getErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof RequestError || error instanceof Error) {
    return withReference(error.message || fallback, error);
  }

  return fallback;
}
