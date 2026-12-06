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
 * innerHTML when it creates a <script> on the client (`"<script></script>"`)
 * and to apply dangerouslySetInnerHTML; both happen when the root layout
 * remounts (Try again on the global error page), with the layout's one inline
 * script. The policy lets exactly those two strings through.
 * e2e/security-pages.spec.mjs checks every page for violations.
 */

/**
 * "enforce": Trusted Types are required. A string the default policy does
 * not allow is refused (the policy returns null), so the browser blocks the
 * sink with a TypeError and files a violation report.
 * "report-only": the directives move to Content-Security-Policy-Report-Only:
 * the same strings are reported but nothing is blocked.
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
 *   origin's /_next/static/ files, Next's chunks (an off-origin assetPrefix
 *   or CDN would be refused);
 * - HTML (innerHTML, insertAdjacentHTML, document.write, ...): passed only
 *   for exactly `<script></script>` and exactly the text of the inline script
 *   that creates this policy (read from document.currentScript, so it is the
 *   string layout.tsx rendered: policy plus theme script), which React writes
 *   with innerHTML when the root layout remounts;
 * - script text (eval-like sinks, script.text): never.
 * Everything else gets null. The policy must never throw: an exception from a
 * policy is rethrown at the sink without a violation event or report, while
 * null makes the browser block the call itself, with a TypeError and a report.
 * The script is inlined in an HTML <script>, so it must never contain
 * "</script" or "<!--" itself (hence "<\/script>" in the JS string).
 */
export function trustedTypesPolicyScript(
  mode: TrustedTypesMode = TRUSTED_TYPES_MODE,
  dev: boolean = process.env.NODE_ENV === "development"
): string {
  if (mode === "off") return "";
  return (
    `try{if(window.trustedTypes&&trustedTypes.createPolicy){` +
    `var s=document.currentScript,own=s&&s.text||"";` +
    `trustedTypes.createPolicy("default",{` +
    `createHTML:function(h){return h==="<script><\\/script>"||(own!==""&&h===own)?h:null},` +
    // Dev only: Turbopack/React refresh run eval()-ed module code.
    `createScript:`+(dev?"function(s){return s}":"function(){return null}")+`,` +
    `createScriptURL:function(u){var x;try{x=new URL(u,location.href)}catch(e){return null}` +
    `return x.origin===location.origin&&x.pathname.indexOf("/_next/static/")===0?u:null}})}}catch(e){}`
  );
}
