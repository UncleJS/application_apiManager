// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
// First-login password change, voluntary change and login rate limit, against
// a fresh install (the bootstrap global-admin must still have its first
// password). Run with e2e/run.sh.
import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

const ADMIN = process.env.E2E_ADMIN_USER ?? "global-admin";
const FIRST_PASSWORD = process.env.E2E_ADMIN_PASSWORD;
const NEW_PASSWORD = `e2e-New-Pass-${Date.now()}`;
const WCAG_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

/** @type {import("@playwright/test").Page} */
let page;
/** Every CSP violation seen on any page of the run. */
const cspViolations = [];

async function expectAxeClean(label) {
  // No hover state, and let colour transitions (e.g. after a theme switch) end.
  await page.mouse.move(0, 0);
  await page.waitForTimeout(400);
  const results = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
  const summary = results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
  expect(summary, `axe violations on ${label}`).toEqual([]);
}

async function signIn(username, password) {
  await page.getByLabel("Username").fill(username);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

async function fillChange(current, next, confirm = next) {
  await page.getByLabel("Current password", { exact: true }).fill(current);
  await page.getByLabel("New password", { exact: true }).fill(next);
  await page.getByLabel("Confirm new password", { exact: true }).fill(confirm);
  await page.getByRole("button", { name: "Change password" }).click();
}

test.describe.serial("password change", () => {
  test.beforeAll(async ({ browser }) => {
    expect(FIRST_PASSWORD, "E2E_ADMIN_PASSWORD must be set").toBeTruthy();
    const context = await browser.newContext();
    page = await context.newPage();
    await page.exposeFunction("__e2eCsp", (text) => cspViolations.push(text));
    await page.addInitScript(() => {
      document.addEventListener("securitypolicyviolation", (event) => {
        // @ts-ignore exposed by the test
        window.__e2eCsp(`${event.violatedDirective} ${event.blockedURI} ${location.pathname}`);
      });
    });
    page.on("console", (msg) => {
      if (/Content Security Policy|Refused to (execute|load|apply)/i.test(msg.text())) cspViolations.push(msg.text());
    });
  });

  test("bootstrap admin is sent to the change page after signing in", async () => {
    await page.goto("/apis");
    await expect(page).toHaveURL(/\/login/);
    await signIn(ADMIN, FIRST_PASSWORD);
    await expect(page).toHaveURL(/\/change-password$/);
    await expect(page.getByRole("heading", { level: 1, name: "Change password" })).toBeVisible();
    await expect(page.getByText("Set a new password before you continue.")).toBeVisible();
    // Forced mode: no way around it, only sign out.
    await expect(page.getByRole("link", { name: "Cancel" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
  });

  test("an admin page while forced goes back to the change page", async () => {
    await page.goto("/users");
    await expect(page).toHaveURL(/\/change-password\?returnTo=%2Fusers$/);
    await expect(page.getByLabel("Current password", { exact: true })).toBeVisible();
  });

  test("the change page is axe clean in both themes and the theme toggle works", async () => {
    const html = page.locator("html");
    await expect(html).toHaveAttribute("data-theme", "dark");
    await expectAxeClean("change page (dark)");
    const toggle = page.getByRole("button", { name: "Dark theme" });
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await toggle.click();
    await expect(html).toHaveAttribute("data-theme", "light");
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await expectAxeClean("change page (light)");
    // The choice survives a reload (pre-paint script).
    await page.reload();
    await expect(html).toHaveAttribute("data-theme", "light");
    await page.getByRole("button", { name: "Dark theme" }).click();
    await expect(html).toHaveAttribute("data-theme", "dark");
  });

  test("client checks: mismatch and byte limit", async () => {
    await fillChange(FIRST_PASSWORD, NEW_PASSWORD, `${NEW_PASSWORD}x`);
    const confirm = page.getByLabel("Confirm new password", { exact: true });
    await expect(confirm).toHaveAttribute("aria-invalid", "true");
    await expect(confirm).toHaveAccessibleDescription("The passwords do not match.");
    await expect(confirm).toBeFocused();

    // 20 emoji: 20 characters, 80 bytes.
    const emoji = "😀".repeat(20);
    await fillChange(FIRST_PASSWORD, emoji);
    const next = page.getByLabel("New password", { exact: true });
    await expect(next).toHaveAttribute("aria-invalid", "true");
    await expect(next).toHaveAccessibleDescription(/at most 72 bytes; it is 80 bytes/);
    await expectAxeClean("change page with field errors");
  });

  test("a wrong current password shows on the current field", async () => {
    await fillChange("not-the-current-password", NEW_PASSWORD);
    const current = page.getByLabel("Current password", { exact: true });
    await expect(current).toHaveAttribute("aria-invalid", "true");
    await expect(current).toHaveAccessibleDescription("The current password is incorrect.");
    await expect(current).toBeFocused();
    await expect(page).toHaveURL(/\/change-password/);
  });

  test("changing the password continues to the return path", async () => {
    await fillChange(FIRST_PASSWORD, NEW_PASSWORD);
    await expect(page).toHaveURL(/\/users$/);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(page.getByRole("link", { name: "Change password" })).toBeVisible();
    const me = await page.request.get("/api/auth/me");
    expect((await me.json()).user.mustChangePassword).toBe(false);
  });

  test("a server error shows its reference", async () => {
    await page.route("**/api/orgs", (route) =>
      route.fulfill({
        status: 500,
        contentType: "application/json",
        headers: { "x-request-id": "e2e-ref-1234" },
        body: JSON.stringify({ code: "INTERNAL_ERROR", message: "Internal server error", requestId: "e2e-ref-1234" }),
      })
    );
    await page.goto("/orgs");
    await expect(page.getByText("Internal server error. Reference: e2e-ref-1234")).toBeVisible();
    await page.unroute("**/api/orgs");
  });

  test("voluntary change: same form from the sidebar, Cancel goes back", async () => {
    await page.goto("/apis");
    await page.getByRole("link", { name: "Change password" }).click();
    await expect(page).toHaveURL(/\/change-password(\?returnTo=.*)?$/);
    await expect(page.getByLabel("Current password", { exact: true })).toBeVisible();
    await expectAxeClean("voluntary change page");
    await page.getByRole("link", { name: "Cancel" }).click();
    await expect(page).toHaveURL(/\/apis$/);
  });

  test("five wrong current passwords end the session with a clear message", async () => {
    await page.goto("/change-password?returnTo=%2Fusers");
    for (let i = 1; i <= 5; i += 1) {
      await fillChange(`wrong-current-${i}`, `${NEW_PASSWORD}-${i}`);
      if (i < 5) {
        await expect(page.getByLabel("Current password", { exact: true })).toHaveAttribute("aria-invalid", "true");
      }
    }
    // Back to where the user was heading after signing in again.
    await expect(page).toHaveURL(/\/login\?returnTo=%2Fusers&reason=session-revoked$/);
    await expect(page.getByText("You were signed out after too many wrong current passwords. Sign in again.")).toBeVisible();
  });

  test("signing in with the new password goes straight to the app", async () => {
    await signIn(ADMIN, NEW_PASSWORD);
    await expect(page).toHaveURL(/\/users$/);
    await expect(page.getByRole("link", { name: "Change password" })).toBeVisible();
  });

  test("login rate limit shows the wait and disables submit", async () => {
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/\/login/);
    const user = `e2e-nobody-${Date.now()}`;
    // Ten failures lock the address+username pair (backend loginLimit.ts).
    for (let i = 0; i < 10; i += 1) {
      const res = await page.request.post("/api/auth/login", {
        headers: { "X-Requested-With": "XMLHttpRequest", "Content-Type": "application/json" },
        data: { username: user, password: "wrong-password" },
      });
      expect([401, 429]).toContain(res.status());
    }
    await page.goto("/login");
    await signIn(user, "wrong-password");
    await expect(page.getByText(/Too many attempts, try again in \d+ s\./).first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Sign in" })).toBeDisabled();
    await expectAxeClean("login page rate limited");
  });

  test("no CSP violations on any page", async () => {
    expect(cspViolations).toEqual([]);
  });
});
