// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { NextResponse, type NextRequest } from "next/server";
import { TRUSTED_TYPES_MODE, trustedTypesDirectives, type TrustedTypesMode } from "@/lib/trustedTypes";

/** Same-origin endpoint that receives CSP reports (app/csp-report/route.ts). */
export const CSP_REPORT_PATH = "/csp-report";

function newNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes));
}

/**
 * The enforced policy. Scripts run only with this request's nonce, plus what
 * those scripts load ('strict-dynamic'); Next adds the nonce to its own
 * scripts when it finds it in the request's CSP header. Trusted Types are part
 * of it unless lib/trustedTypes.ts switches them to report-only or off.
 */
export function buildCsp(
  nonce: string,
  ttMode: TrustedTypesMode = TRUSTED_TYPES_MODE,
  dev: boolean = process.env.NODE_ENV === "development"
): string {
  return [
    "default-src 'self'",
    `script-src 'nonce-${nonce}' 'strict-dynamic' 'report-sample'${dev ? " 'unsafe-eval'" : ""}`,
    `style-src 'self' 'nonce-${nonce}' 'report-sample'`,
    // `next dev` only (scripts/dev.sh --ui): eval for Turbopack module code, and the dev
    // indicator and error overlay inject <style> elements and style
    // attributes. Production (NODE_ENV=production) gets none of these.
    ...(dev ? ["style-src-attr 'unsafe-inline'", "style-src-elem 'self' 'unsafe-inline'"] : []),
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    ...(ttMode === "enforce" ? trustedTypesDirectives() : []),
    "report-to csp",
    `report-uri ${CSP_REPORT_PATH}`,
  ].join("; ");
}

/**
 * The report-only policy: Trusted Types only, and only when they are switched
 * to report-only (an emergency setting); otherwise none is sent.
 */
export function buildCspReportOnly(ttMode: TrustedTypesMode = TRUSTED_TYPES_MODE): string | null {
  if (ttMode !== "report-only") return null;
  return [...trustedTypesDirectives(), "report-to csp", `report-uri ${CSP_REPORT_PATH}`].join("; ");
}

export function proxy(request: NextRequest) {
  const nonce = newNonce();
  const csp = buildCsp(nonce);

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", csp);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", csp);
  const reportOnly = buildCspReportOnly();
  if (reportOnly) response.headers.set("Content-Security-Policy-Report-Only", reportOnly);
  response.headers.set("Reporting-Endpoints", `csp="${CSP_REPORT_PATH}"`);
  return response;
}

export const config = {
  matcher: [
    {
      // Pages only: not static assets or the report endpoint, and not
      // prefetches (they reuse the page's nonce).
      source: "/((?!_next/static|_next/image|favicon.ico|csp-report).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
