// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { NextResponse, type NextRequest } from "next/server";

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
 * scripts when it finds it in the request's CSP header.
 */
export function buildCsp(nonce: string): string {
  return [
    "default-src 'self'",
    `script-src 'nonce-${nonce}' 'strict-dynamic' 'report-sample'`,
    `style-src 'self' 'nonce-${nonce}' 'report-sample'`,
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    "report-to csp",
    `report-uri ${CSP_REPORT_PATH}`,
  ].join("; ");
}

/** Trusted Types, report-only first: shows DOM XSS sinks without breaking. */
export const CSP_REPORT_ONLY = [
  "require-trusted-types-for 'script'",
  "report-to csp",
  `report-uri ${CSP_REPORT_PATH}`,
].join("; ");

export function proxy(request: NextRequest) {
  const nonce = newNonce();
  const csp = buildCsp(nonce);

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", csp);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", csp);
  response.headers.set("Content-Security-Policy-Report-Only", CSP_REPORT_ONLY);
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
