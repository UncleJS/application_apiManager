// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
// The enforced CSP (with Trusted Types) on every kind of page, and a tour of
// every admin page, dialog and widget that must run without a single CSP or
// Trusted Types violation. Runs after password-change.spec.mjs (files run in
// name order, one worker): it signs in with E2E_ADMIN_NEW_PASSWORD.
// The frontend log is checked for violation reports by e2e/run.sh afterwards.
import { test, expect } from "@playwright/test";
import { ADMIN, NEW_PASSWORD, signIn, trackCspViolations } from "./helpers.mjs";

/** @type {import("@playwright/test").Page} */
let page;
const cspViolations = [];

/** Checks shared by every page response's enforced CSP. */
function expectEnforcedCsp(csp, label) {
  expect(csp, `CSP header on ${label}`).toBeTruthy();
  expect(csp, label).toContain("require-trusted-types-for 'script'");
  expect(csp, label).toMatch(/(^|; )trusted-types default(;|$)/);
  expect(csp, label).toMatch(/script-src 'nonce-[A-Za-z0-9+/=]+' 'strict-dynamic'/);
}

test.describe.serial("CSP, Trusted Types and every admin page", () => {
  test.beforeAll(async ({ browser }) => {
    expect(NEW_PASSWORD, "E2E_ADMIN_NEW_PASSWORD must be set (e2e/run.sh sets it)").toBeTruthy();
    const context = await browser.newContext();
    page = await context.newPage();
    await trackCspViolations(page, cspViolations);
  });

  test("the enforced CSP requires Trusted Types on the login, app and 404 pages", async () => {
    // page.request: the headers exactly as served (helpers.mjs rewrites only page navigations).
    const login = await page.request.get("/login");
    expect(login.status()).toBe(200);
    expectEnforcedCsp(login.headers()["content-security-policy"], "/login");
    expect(login.headers()["content-security-policy-report-only"], "no report-only CSP while enforced").toBeUndefined();
    // Signed out: /users redirects, but the redirect and its target carry the header too.
    const users = await page.request.get("/users", { maxRedirects: 0 });
    expectEnforcedCsp(users.headers()["content-security-policy"], "/users");
    const missing = await page.request.get("/no-such-page");
    expect(missing.status()).toBe(404);
    expectEnforcedCsp(missing.headers()["content-security-policy"], "404 page");
  });

  test("the default policy only lets this origin's /_next/static/ scripts and React's exact script HTML through", async () => {
    // Called directly, not through a DOM sink, so nothing is reported and the
    // run's zero-violation checks stay meaningful. Refused input gets null
    // (the policy never throws, so the browser can block and report it).
    await page.goto("/login");
    const result = await page.evaluate(() => {
      const policy = window.trustedTypes?.defaultPolicy;
      if (!policy) return "no default policy";
      const inline = [...document.scripts].find((s) => !s.src && s.text.includes('createPolicy("default"'));
      const outcome = {};
      for (const [name, call] of /** @type {const} */ ([
        ["static chunk", () => policy.createScriptURL(`${location.origin}/_next/static/chunks/x.js`)],
        ["relative static chunk", () => policy.createScriptURL("/_next/static/chunks/x.js")],
        ["foreign script URL", () => policy.createScriptURL("https://example.com/_next/static/x.js")],
        ["same-origin non-static URL", () => policy.createScriptURL("/api/x.js")],
        ["empty script HTML", () => policy.createHTML("<script></script>")],
        ["inline layout script HTML", () => policy.createHTML(inline?.text ?? "missing")],
        ["other HTML", () => policy.createHTML("<b>x</b>")],
        ["script text", () => policy.createScript("1")],
      ])) {
        try {
          // A direct call wraps the policy's null as an empty Trusted value;
          // at a sink, null blocks the call (and reports it).
          outcome[name] = String(call()) === "" ? "refused" : "allowed";
        } catch (e) {
          outcome[name] = `threw ${e}`;
        }
      }
      return outcome;
    });
    expect(result).toEqual({
      "static chunk": "allowed",
      "relative static chunk": "allowed",
      "foreign script URL": "refused",
      "same-origin non-static URL": "refused",
      "empty script HTML": "allowed",
      "inline layout script HTML": "allowed",
      "other HTML": "refused",
      "script text": "refused",
    });
  });

  test("sign in with the changed admin password", async () => {
    await page.goto("/login?returnTo=%2Forgs");
    await signIn(page, ADMIN, NEW_PASSWORD);
    await expect(page).toHaveURL(/\/orgs$/);
    await expect(page.getByRole("heading", { level: 1, name: "Organizations" })).toBeVisible();
  });

  test("organisations: create, edit dialog", async () => {
    const name = `e2e-org-${Date.now()}`;
    await page.getByLabel("Name", { exact: true }).first().fill(name);
    await page.getByRole("button", { name: "Create" }).click();
    const row = page.getByRole("row").filter({ hasText: name });
    await expect(row).toBeVisible();
    await row.getByRole("button", { name: /^Edit/ }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();
  });

  test("users: add and edit dialogs, permissions and windows editors", async () => {
    await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Users" }).click();
    await expect(page).toHaveURL(/\/users$/);
    await page.getByRole("button", { name: "Add User" }).click();
    let dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();

    const row = page.getByRole("row").filter({ hasText: ADMIN });
    await row.getByRole("button", { name: /^Edit/ }).click();
    dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();

    await row.getByRole("button", { name: /^Perms/ }).click();
    await expect(row.getByRole("button", { name: /^Perms/ })).toHaveAttribute("aria-expanded", "true");
    await row.getByRole("button", { name: /^Windows/ }).click();
    await expect(page.getByRole("table", { name: /Access windows for/ })).toBeVisible();
  });

  test("APIs: add dialog", async () => {
    await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "APIs" }).click();
    await expect(page).toHaveURL(/\/apis$/);
    await page.getByRole("button", { name: "Add API" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();
  });

  test("API tokens: create dialog, the created token, its Copy button", async () => {
    // A token needs an API to put in it.
    const stamp = Date.now();
    const me = await (await page.request.get("/api/auth/me")).json();
    const api = await page.request.post("/api/apis", {
      headers: { "X-Requested-With": "XMLHttpRequest", "Content-Type": "application/json" },
      data: {
        organizationId: me.user.organizationId,
        name: `e2e-tour-${stamp}`,
        basePath: `/e2e-tour-${stamp}`,
        targetUrl: "https://example.com",
        isPublic: false,
        alwaysOn: true,
      },
    });
    expect(api.status(), await api.text()).toBe(201);

    await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "API tokens" }).click();
    await expect(page).toHaveURL(/\/tokens$/);
    await page.getByRole("button", { name: "New token" }).click();
    let dialog = page.getByRole("dialog", { name: "New API token" });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();

    await page.getByRole("button", { name: "New token" }).click();
    dialog = page.getByRole("dialog", { name: "New API token" });
    await dialog.getByLabel("Name").fill(`e2e tour ${stamp}`);
    await dialog.getByRole("checkbox", { name: new RegExp(`e2e-tour-${stamp}`) }).check();
    await dialog.getByRole("button", { name: "Create token" }).click();
    const created = page.getByRole("dialog", { name: "Token created" });
    await expect(created).toBeVisible();
    // Copied or not (no clipboard permission in this context), the button must
    // not trip Trusted Types or throw.
    await created.getByRole("button", { name: "Copy token" }).click();
    await expect(created.getByRole("status")).toHaveText(/Token copied|Copy failed/);
    await created.getByRole("button", { name: "Done" }).click();
    await expect(created).toBeHidden();
  });

  test("reports: date calendar, load and tabs", async () => {
    await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Reports" }).click();
    await expect(page).toHaveURL(/\/reports$/);
    await page.getByRole("button", { name: "Choose date" }).first().click();
    const calendar = page.getByRole("dialog");
    await expect(calendar).toBeVisible();
    await calendar.getByRole("button", { name: "Previous month" }).click();
    await calendar.getByRole("button", { name: "Next month" }).click();
    await calendar.getByRole("gridcell").getByRole("button").first().click();
    await expect(calendar).toBeHidden();
    await expect(page.getByLabel("From", { exact: true })).toHaveValue(/^\d{4}-\d{2}-\d{2}$/);
    await page.getByRole("button", { name: "Load Report" }).click();
    await expect(page.getByRole("button", { name: "Load Report" })).toBeEnabled();
    for (const tab of ["Orgs Monthly", "Users Weekly", "Users Monthly"]) {
      await page.getByRole("tab", { name: tab }).click();
      await expect(page.getByRole("tab", { name: tab })).toHaveAttribute("aria-selected", "true");
    }
  });

  test("sessions: filters", async () => {
    await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Sessions" }).click();
    await expect(page).toHaveURL(/\/sessions$/);
    await page.getByLabel("Status").selectOption("active");
    await expect(page.getByRole("heading", { level: 1, name: "Sessions" })).toBeVisible();
  });

  test("audit log: filters and rows", async () => {
    await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Audit log" }).click();
    await expect(page).toHaveURL(/\/audit-log$/);
    await expect(page.getByRole("heading", { level: 1, name: "Audit log" })).toBeVisible();
    await page.getByLabel("Entity").selectOption("org");
    await page.getByRole("button", { name: "Choose date" }).first().click();
    const calendar = page.getByRole("dialog");
    await expect(calendar).toBeVisible();
    await calendar.getByRole("gridcell").getByRole("button").first().click();
    await expect(calendar).toBeHidden();
    await expect(page.getByRole("table", { name: "Audit log" })).toBeVisible();
  });

  test("theme toggle on an admin page", async () => {
    const html = page.locator("html");
    const toggle = page.getByRole("button", { name: "Dark theme" });
    await toggle.click();
    await expect(html).toHaveAttribute("data-theme", "light");
    await page.reload();
    await expect(html).toHaveAttribute("data-theme", "light");
    await page.getByRole("button", { name: "Dark theme" }).click();
    await expect(html).toHaveAttribute("data-theme", "dark");
  });

  test("404 page", async () => {
    const res = await page.goto("/no-such-page");
    expect(res?.status()).toBe(404);
    await expect(page.getByRole("heading", { level: 1, name: "Page not found" })).toBeVisible();
    await page.getByRole("link", { name: "Go to APIs" }).click();
    await expect(page).toHaveURL(/\/apis$/);
  });

  test("global error page, and Try again brings the app back", async () => {
    // A report body without its fields makes the page throw while rendering;
    // with no nearer error boundary, the global error page takes over.
    await page.route("**/api/reports/**", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: "{}" })
    );
    await page.goto("/reports");
    await page.getByRole("button", { name: "Load Report" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Something went wrong" })).toBeVisible();
    await page.unroute("**/api/reports/**");
    // Try again remounts the root layout on the client, inline <head> script
    // included: React writes it with innerHTML, which the default policy must
    // let through (only that exact script), or the app stays broken.
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Reports" })).toBeVisible();
    await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "APIs" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "APIs" })).toBeVisible();
    // The theme toggle still works after the remount.
    await page.getByRole("button", { name: "Dark theme" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await page.getByRole("button", { name: "Dark theme" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  });

  test("no CSP or Trusted Types violations on any page", async () => {
    // Let any queued report reach /csp-report before the browser closes (run.sh checks the log).
    await page.waitForTimeout(2000);
    expect(cspViolations).toEqual([]);
  });
});
