// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
// Shared helpers for the e2e specs (not a spec itself: no .spec.mjs suffix).

/** The bootstrap global-admin and its passwords (passed in by e2e/run.sh). */
export const ADMIN = process.env.E2E_ADMIN_USER ?? "global-admin";
export const FIRST_PASSWORD = process.env.E2E_ADMIN_PASSWORD;
/** Set by password-change.spec.mjs; recoverable from e2e/.last-admin-password. */
export const NEW_PASSWORD = process.env.E2E_ADMIN_NEW_PASSWORD;

// Console text Chromium prints for CSP and Trusted Types violations, enforced
// or report-only.
const VIOLATION_TEXT =
  /Content Security Policy|Refused to (execute|load|apply|create)|Trusted ?Type|requires 'Trusted(HTML|Script|ScriptURL)'/i;

/**
 * Collect every CSP and Trusted Types violation on this page, enforced or
 * report-only, into `sink`: from the securitypolicyviolation event (added
 * before any page script runs), from the console, and every uncaught page
 * error (a sink blocked by enforced Trusted Types throws a TypeError, and an
 * exception thrown inside a policy is not reported as a violation at all).
 * @param {import("@playwright/test").Page} page
 * @param {string[]} sink
 */
export async function trackCspViolations(page, sink) {
  await page.exposeFunction("__e2eCsp", (text) => sink.push(text));
  await page.addInitScript(() => {
    document.addEventListener(
      "securitypolicyviolation",
      (event) => {
        // @ts-ignore exposed by the test
        window.__e2eCsp(
          `${event.disposition} ${event.effectiveDirective} ${event.blockedURI} ${location.pathname} ${event.sample ?? ""}`
        );
      },
      true
    );
  });
  page.on("console", (msg) => {
    if (VIOLATION_TEXT.test(msg.text())) sink.push(`console: ${msg.text()}`);
  });
  page.on("pageerror", (error) => sink.push(`pageerror: ${error.name}: ${error.message}`));
  await useReportUri(page);
}

/**
 * Make reports reach /csp-report during the run. With `report-to`, Chromium
 * sends CSP reports through the Reporting API, whose uploads never complete
 * in this container against Caddy's untrusted internal CA (they stay queued).
 * Without it, Chromium uses the policy's `report-uri`, the same endpoint,
 * which does arrive. So for page documents only, the `report-to` directive
 * and the Reporting-Endpoints header are dropped; every other directive is
 * passed through unchanged. The CSP header checks use page.request, which
 * this route does not touch.
 * @param {import("@playwright/test").Page} page
 */
async function useReportUri(page) {
  await page.route("**/*", async (route) => {
    if (route.request().resourceType() !== "document") return route.fallback();
    const response = await route.fetch({ maxRedirects: 0 });
    const headers = response.headers();
    delete headers["reporting-endpoints"];
    for (const name of ["content-security-policy", "content-security-policy-report-only"]) {
      if (headers[name]) {
        headers[name] = headers[name]
          .split(";")
          .map((d) => d.trim())
          .filter((d) => d && !/^report-to\b/i.test(d))
          .join("; ");
      }
    }
    return route.fulfill({ response, headers });
  });
}

/** @param {import("@playwright/test").Page} page */
export async function signIn(page, username, password) {
  await page.getByLabel("Username").fill(username);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}
