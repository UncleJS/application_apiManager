// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
/**
 * Parsing and rate limiting for CSP violation reports (app/csp-report).
 *
 * Everything that reaches the log is checked against a fixed shape: a
 * directive name, an http(s) origin or a known keyword. Anything else becomes
 * "-", so a report can never forge or split log lines.
 */

export const MAX_REPORT_BODY_BYTES = 8 * 1024;
export const MAX_REPORT_ENTRIES = 10;

const DIRECTIVE = /^[a-z-]{1,40}$/;
// blocked-uri / blockedURL values that are not URLs.
const KEYWORDS = new Set([
  "inline",
  "eval",
  "wasm-eval",
  "self",
  "data",
  "blob",
  "trusted-types-policy",
  "trusted-types-sink",
]);

export function safeDirective(value: unknown): string {
  return typeof value === "string" && DIRECTIVE.test(value) ? value : "-";
}

export function safeBlocked(value: unknown): string {
  if (typeof value !== "string" || !value) return "-";
  if (KEYWORDS.has(value)) return value;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "-";
  }
  if (url.protocol === "http:" || url.protocol === "https:") return url.origin;
  // data:, blob: and similar: the scheme keyword only, never the content.
  const scheme = url.protocol.slice(0, -1);
  return KEYWORDS.has(scheme) ? scheme : "-";
}

export type ReportSummary = { directive: string; blocked: string; disposition: "enforce" | "report-only" };

export function summarizeReport(entry: unknown): ReportSummary | null {
  if (!entry || typeof entry !== "object") return null;
  const e = entry as Record<string, unknown>;
  // Reporting API: { type: "csp-violation", body: {...} }; report-uri: { "csp-report": {...} }.
  const body = (e.body ?? e["csp-report"]) as Record<string, unknown> | undefined;
  if (!body || typeof body !== "object") return null;
  return {
    directive: safeDirective(body.effectiveDirective ?? body["effective-directive"] ?? body["violated-directive"]),
    blocked: safeBlocked(body.blockedURL ?? body["blocked-uri"]),
    disposition: body.disposition === "report" ? "report-only" : "enforce",
  };
}

export function formatReportLog(s: ReportSummary): string {
  return `csp-violation ${s.disposition} directive=${s.directive} blocked=${s.blocked}`;
}

/** The body as text, reading at most maxBytes; null if it is larger. */
export async function readCappedBody(body: ReadableStream<Uint8Array> | null, maxBytes = MAX_REPORT_BODY_BYTES): Promise<string | null> {
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/**
 * Fixed-window log limiter: at most perClient lines per client and total lines
 * overall per window. Tracks at most maxClients clients per window.
 */
export function createLogLimiter({ windowMs = 60_000, perClient = 20, total = 100, maxClients = 1000 } = {}) {
  let windowStart = 0;
  let loggedTotal = 0;
  const byClient = new Map<string, number>();
  return (client: string, now = Date.now()): boolean => {
    if (now - windowStart >= windowMs) {
      windowStart = now;
      loggedTotal = 0;
      byClient.clear();
    }
    if (loggedTotal >= total) return false;
    const count = byClient.get(client) ?? 0;
    if (count >= perClient) return false;
    if (count === 0 && byClient.size >= maxClients) return false;
    byClient.set(client, count + 1);
    loggedTotal++;
    return true;
  };
}
