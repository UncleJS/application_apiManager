// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
/**
 * Trusted Types for the admin UI: the mode switch, the CSP directives it adds
 * (proxy.ts) and the "default" policy (inline in <head>, app/layout.tsx).
 *
 * What needs a policy: the app itself writes no HTML, script text or script
 * URLs into DOM sinks. Next's client runtime (Turbopack build) loads chunks by
 * assigning a string to script.src, which goes through the "default" policy.
 * Next creates its own "nextjs" policy only in the Pages Router chunk loader
 * and "nextjs#bundler" only in webpack builds; this app uses neither (no
 * pages/ directory, Turbopack), so they are not allowed. React 19 uses
 * innerHTML only when it creates a <script> or applies dangerouslySetInnerHTML
 * on the client; the app's one inline script is server-rendered, so that never
 * happens. e2e/security-pages.spec.mjs checks every page for violations.
 */

/**
 * "enforce": Trusted Types are required; the default policy throws for
 * anything it does not allow.
 * "report-only": the directives move to Content-Security-Policy-Report-Only
 * and the default policy returns null instead of throwing (a throw would
 * still break the caller), so violations are reported but nothing breaks.
 * "off": no Trusted Types directives and no default policy.
 * Emergency switch: docs/operations.md, "Admin UI security headers".
 */
export type TrustedTypesMode = "enforce" | "report-only" | "off";
export const TRUSTED_TYPES_MODE: TrustedTypesMode = "enforce";

/** The only policy names the page may create (`trusted-types`). */
export const TRUSTED_TYPES_POLICIES = ["default"] as const;

/** The Trusted Types CSP directives, for the enforced or report-only header. */
export function trustedTypesDirectives(): string[] {
  return ["require-trusted-types-for 'script'", `trusted-types ${TRUSTED_TYPES_POLICIES.join(" ")}`];
}

/**
 * The "default" policy, created before any app code runs (inline, with the CSP
 * nonce). It is called for every plain string that reaches a Trusted Types
 * sink:
 * - script URLs (script.src, setAttribute("src")): passed only for this
 *   origin's /_next/static/ files, Next's chunks;
 * - HTML (innerHTML, insertAdjacentHTML, document.write, ...) and script text
 *   (eval-like sinks, script.text): never.
 * Anything not passed throws a TypeError at the sink, so the blocked call
 * fails loudly where it happens (and the browser files a report). In
 * report-only mode it returns null instead: reported, not broken.
 */
export function trustedTypesPolicyScript(mode: TrustedTypesMode = TRUSTED_TYPES_MODE): string {
  if (mode === "off") return "";
  const deny =
    mode === "enforce"
      ? `function(){throw new TypeError("Blocked by the Trusted Types default policy")}`
      : `function(){return null}`;
  return (
    `try{if(window.trustedTypes&&trustedTypes.createPolicy){var d=${deny};` +
    `trustedTypes.createPolicy("default",{createHTML:d,createScript:d,` +
    `createScriptURL:function(u){var x;try{x=new URL(u,location.href)}catch(e){return d()}` +
    `return x.origin===location.origin&&x.pathname.indexOf("/_next/static/")===0?u:d()}})}}catch(e){}`
  );
}
