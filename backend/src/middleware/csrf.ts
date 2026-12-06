// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { buildError, type ErrorPayload } from "../utils/errors";

// CSRF / cross-site request defence for the admin listener (Fetch Metadata,
// modern-web-guidance `security` §3.7). Runs in onRequest, i.e. before routing,
// body parsing and authentication, so a rejected request learns nothing about
// sessions or resources.
//
// Rules:
// 1. `Sec-Fetch-Site`, when present, must be `same-origin` or `none`. `same-site`
//    is NOT allowed: the gateway host (gw.localhost) is same-site with the admin
//    host and serves untrusted upstream content.
// 2. `Origin`, when present, must equal the configured admin origin.
// 3. State-changing methods (POST, PUT, PATCH, DELETE) must carry a non-empty
//    `X-Requested-With` header. A cross-site form or a no-cors fetch cannot set
//    it, and setting it cross-origin needs a CORS preflight that only the admin
//    origin passes. This also covers body-less POSTs (archive, revoke, logout).
// 4. A state-changing request with a body must be `Content-Type: application/json`.
//
// Non-browser clients (curl, scripts) send neither Sec-Fetch-Site nor Origin;
// rules 3 and 4 still apply to them, which is what makes allowing an absent
// Sec-Fetch-Site safe.

export const CSRF_HEADER = "x-requested-with";
export const CSRF_VARY = "Origin, Sec-Fetch-Site";

const STATE_CHANGING = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const ALLOWED_FETCH_SITES = new Set(["same-origin", "none"]);

export type CsrfRejection = { status: number; error: ErrorPayload };

function hasBody(headers: Headers): boolean {
  if (headers.has("transfer-encoding")) {
    return true;
  }
  const length = headers.get("content-length");
  if (length === null) {
    return false;
  }
  const parsed = Number.parseInt(length, 10);
  return !Number.isFinite(parsed) || parsed > 0;
}

function isJsonContentType(value: string | null): boolean {
  if (!value) {
    return false;
  }
  return value.split(";")[0].trim().toLowerCase() === "application/json";
}

/** Returns a rejection for a request the admin listener must refuse, or null. */
export function checkAdminRequest(request: Request, adminOrigin: string): CsrfRejection | null {
  const headers = request.headers;
  const site = headers.get("sec-fetch-site");
  if (site !== null && !ALLOWED_FETCH_SITES.has(site.trim().toLowerCase())) {
    return { status: 403, error: buildError("CROSS_SITE_REQUEST", "Cross-site request rejected") };
  }

  const origin = headers.get("origin");
  if (origin !== null && origin.replace(/\/+$/, "") !== adminOrigin.replace(/\/+$/, "")) {
    return { status: 403, error: buildError("ORIGIN_MISMATCH", "Request origin is not allowed") };
  }

  if (!STATE_CHANGING.has(request.method.toUpperCase())) {
    return null;
  }

  if (!headers.get(CSRF_HEADER)?.trim()) {
    return {
      status: 403,
      error: buildError("CSRF_HEADER_REQUIRED", "State-changing requests must send the X-Requested-With header")
    };
  }

  if (hasBody(headers) && !isJsonContentType(headers.get("content-type"))) {
    return {
      status: 415,
      error: buildError("UNSUPPORTED_MEDIA_TYPE", "Request body must be application/json")
    };
  }

  return null;
}

/** Merge Vary values without duplicates (case-insensitive). */
export function mergeVary(existing: string | number | undefined, extra: string): string {
  const seen = new Map<string, string>();
  for (const part of `${existing ?? ""},${extra}`.split(",")) {
    const value = part.trim();
    if (value && !seen.has(value.toLowerCase())) {
      seen.set(value.toLowerCase(), value);
    }
  }
  return [...seen.values()].join(", ");
}

/**
 * Elysia onRequest hook body: sets Vary and short-circuits rejected requests.
 * Register it AFTER the CORS plugin, whose own onRequest writes `Vary: Origin`;
 * this hook then merges Sec-Fetch-Site into it instead of being overwritten.
 */
export function csrfGuard(adminOrigin: string) {
  return ({ request, set }: { request: Request; set: { headers: Record<string, string | number> } }) => {
    const varyKey = Object.keys(set.headers).find((key) => key.toLowerCase() === "vary") ?? "vary";
    const vary = mergeVary(set.headers[varyKey], CSRF_VARY);
    delete set.headers[varyKey];
    set.headers["vary"] = vary;
    const rejection = checkAdminRequest(request, adminOrigin);
    if (!rejection) {
      return;
    }
    return new Response(JSON.stringify(rejection.error), {
      status: rejection.status,
      headers: { "content-type": "application/json", vary }
    });
  };
}
