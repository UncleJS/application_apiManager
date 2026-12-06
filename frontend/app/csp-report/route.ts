// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
/**
 * Receives CSP and Trusted Types violation reports (report-uri and the
 * Reporting API's report-to). Logs a short line per report and keeps nothing:
 * only the directive and the origin of the blocked resource, each checked
 * against a fixed shape (lib/cspReport.ts), never the page path, query, sample
 * or client details. The body is streamed and reading stops at 8 KiB, chunked
 * or not; logging is rate-limited per client and overall. Always 204.
 */
import {
  MAX_REPORT_BODY_BYTES,
  MAX_REPORT_ENTRIES,
  createLogLimiter,
  formatReportLog,
  readCappedBody,
  summarizeReport,
} from "@/lib/cspReport";

const mayLog = createLogLimiter();

const noContent = () => new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });

/** Caddy sets X-Forwarded-For to the peer it saw; the last entry is that peer. */
function clientKey(request: Request): string {
  const last = (request.headers.get("x-forwarded-for") ?? "").split(",").pop()?.trim() ?? "";
  return last.slice(0, 64) || "unknown";
}

export async function POST(request: Request) {
  if (Number(request.headers.get("content-length") ?? "0") > MAX_REPORT_BODY_BYTES) return noContent();

  const text = await readCappedBody(request.body);
  if (!text) return noContent();

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return noContent();
  }

  const client = clientKey(request);
  const entries = Array.isArray(parsed) ? parsed.slice(0, MAX_REPORT_ENTRIES) : [parsed];
  for (const entry of entries) {
    const summary = summarizeReport(entry);
    if (summary && mayLog(client)) console.warn(formatReportLog(summary));
  }
  return noContent();
}
