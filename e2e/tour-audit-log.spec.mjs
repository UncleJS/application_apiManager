// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
// The audit log page end to end: rename an organisation in the UI, open the
// Audit log and find the ORG_UPDATE row with the name before and after, then
// check the filters, the date format and accessibility. Run with e2e/run.sh.
//
// Runs after password-change.spec.mjs (files run in name order, one worker):
// it signs in as the bootstrap global-admin with E2E_ADMIN_NEW_PASSWORD.
import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { ADMIN, NEW_PASSWORD, signIn, trackCspViolations } from "./helpers.mjs";

const WCAG_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const STAMP = Date.now();
const OLD_NAME = `e2e-audit-${STAMP}`;
const NEW_NAME = `e2e-audit-renamed-${STAMP}`;

/** @type {import("@playwright/test").Page} */
let page;
const cspViolations = [];

test.describe.serial("audit log", () => {
  test.beforeAll(async ({ browser }) => {
    expect(NEW_PASSWORD, "E2E_ADMIN_NEW_PASSWORD must be set (e2e/run.sh sets it)").toBeTruthy();
    const context = await browser.newContext();
    page = await context.newPage();
    await trackCspViolations(page, cspViolations);
    await page.goto("/login?returnTo=%2Forgs");
    await signIn(page, ADMIN, NEW_PASSWORD);
    await expect(page).toHaveURL(/\/orgs$/);
  });

  test("rename an organisation", async () => {
    await page.getByLabel("Name", { exact: true }).first().fill(OLD_NAME);
    await page.getByRole("button", { name: "Create" }).click();
    const row = page.getByRole("row").filter({ hasText: OLD_NAME });
    await expect(row).toBeVisible();
    await row.getByRole("button", { name: /^Edit/ }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Name").fill(NEW_NAME);
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("row").filter({ hasText: NEW_NAME })).toBeVisible();
  });

  test("the Audit log shows the ORG_UPDATE row with the name before and after", async () => {
    await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Audit log" }).click();
    await expect(page).toHaveURL(/\/audit-log$/);
    await expect(page.getByRole("heading", { level: 1, name: "Audit log" })).toBeVisible();
    const table = page.getByRole("table", { name: "Audit log" });
    const row = table.getByRole("row").filter({ hasText: "ORG_UPDATE" }).filter({ hasText: NEW_NAME }).first();
    await expect(row).toBeVisible();
    await expect(row).toContainText(`name: ${OLD_NAME} → ${NEW_NAME}`);
    await expect(row).toContainText(ADMIN);
    // Local time as yyyy-MM-dd HH:mm:ss, never a locale format.
    await expect(row.getByRole("rowheader")).toHaveText(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    await expect(table).not.toContainText(/AM|PM|\d{1,2}\/\d{1,2}\/\d{4}/);
  });

  test("filters narrow the list", async () => {
    await page.getByLabel("Action").selectOption("ORG_UPDATE");
    await page.getByLabel("Entity").selectOption("org");
    const table = page.getByRole("table", { name: "Audit log" });
    await expect(table.getByRole("row").filter({ hasText: NEW_NAME }).first()).toBeVisible();
    await expect(table).not.toContainText("ORG_CREATE");
    // A day far in the past has no entries: the empty state.
    await page.getByLabel("To", { exact: true }).fill("2000-01-01");
    await expect(page.getByText("No audit entries found.")).toBeVisible();
    await page.getByLabel("To", { exact: true }).fill("");
    await expect(table.getByRole("row").filter({ hasText: NEW_NAME }).first()).toBeVisible();
  });

  test("the page has no accessibility violations", async () => {
    await page.mouse.move(0, 0);
    await page.waitForTimeout(400);
    const results = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
    const summary = results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
    expect(summary, "axe violations on /audit-log").toEqual([]);
  });

  test("no CSP or Trusted Types violations", async () => {
    await page.waitForTimeout(2000);
    expect(cspViolations).toEqual([]);
  });
});
