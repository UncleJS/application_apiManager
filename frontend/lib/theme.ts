// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
export type Theme = "dark" | "light";

/** localStorage key for the user's theme choice. Dark is the default. */
export const THEME_STORAGE_KEY = "theme";
export const DEFAULT_THEME: Theme = "dark";

/**
 * Runs inline in <head> before first paint (with the CSP nonce): applies the
 * saved theme to <html data-theme>, so a light-theme user never sees a dark
 * flash. Kept tiny and free of dependencies; reading storage can throw when
 * site data is blocked, which then leaves the dark default.
 */
export const THEME_PRE_PAINT_SCRIPT =
  `try{var t=localStorage.getItem(${JSON.stringify(THEME_STORAGE_KEY)});` +
  `if(t==="light"||t==="dark")document.documentElement.setAttribute("data-theme",t)}catch(e){}`;

/**
 * Trusted Types "default" policy, created before any app code runs. Next's
 * chunk loader assigns script URLs (script.src / setAttribute("src")); the
 * policy passes this origin's /_next/static/ scripts and returns null for
 * anything else, and has no HTML or script-text conversion at all.
 *
 * While require-trusted-types-for is report-only (proxy.ts), null is the right
 * answer: the browser reports the violation and carries on, so the app's own
 * behaviour stays quiet and any report that arrives is worth a look. Throwing
 * would break the caller even in report-only mode. When the policy is
 * enforced, switch the null to `throw new TypeError(...)` (docs/operations.md,
 * "Admin UI security headers").
 */
export const TRUSTED_TYPES_POLICY_SCRIPT =
  `try{if(window.trustedTypes&&trustedTypes.createPolicy)trustedTypes.createPolicy("default",{` +
  `createScriptURL:function(u){try{var x=new URL(u,location.href);` +
  `if(x.origin===location.origin&&x.pathname.indexOf("/_next/static/")===0)return u}catch(e){}` +
  `return null}})}catch(e){}`;

export function readTheme(): Theme {
  if (typeof document === "undefined") return DEFAULT_THEME;
  return document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
}

/** Apply a theme now and remember it. Still applied if storage is blocked. */
export function applyTheme(theme: Theme) {
  document.documentElement.setAttribute("data-theme", theme);
  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Site data blocked: the theme still applies for this page view.
  }
}

/**
 * Subscribe to theme changes: this tab (attribute changes) and other tabs
 * (the storage event, which is applied here too).
 */
export function subscribeTheme(onChange: () => void): () => void {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  const onStorage = (event: StorageEvent) => {
    if (event.key !== THEME_STORAGE_KEY) return;
    const next = event.newValue === "light" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", next);
  };
  window.addEventListener("storage", onStorage);
  return () => {
    observer.disconnect();
    window.removeEventListener("storage", onStorage);
  };
}
