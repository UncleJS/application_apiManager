// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
// Gateway API tokens end to end: create a token in the UI, call the gateway
// with it (200), revoke it in the UI, call again (401). Run with e2e/run.sh.
//
// Runs after password-change.spec.mjs (files run in name order, one worker):
// it signs in as the bootstrap global-admin with E2E_ADMIN_NEW_PASSWORD.
//
// The test API proxies to https://example.com, so the pod needs outbound
// internet access (DNS and HTTPS) for the 200.
import { test, expect, request as playwrightRequest } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { ADMIN, NEW_PASSWORD, signIn, trackCspViolations } from "./helpers.mjs";

const WCAG_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const STAMP = Date.now();
const API_NAME = `e2e-tok-${STAMP}`;
const BASE_PATH = `/e2e-tok-${STAMP}`;
const TOKEN_NAME = `e2e token ${STAMP}`;
const HEADERS = { "X-Requested-With": "XMLHttpRequest", "Content-Type": "application/json" };

/** The gateway origin: E2E_GATEWAY_URL, else the admin URL with gw. and the next port (install.sh layout). */
function gatewayUrl() {
  if (process.env.E2E_GATEWAY_URL) return process.env.E2E_GATEWAY_URL.replace(/\/+$/, "");
  const admin = new URL(process.env.E2E_BASE_URL ?? "https://admin.localhost:1100");
  admin.hostname = admin.hostname.replace(/^admin\./, "gw.");
  admin.port = String(Number(admin.port || 443) + 1);
  return admin.origin;
}

/** @type {import("@playwright/test").Page} */
let page;
/** @type {import("@playwright/test").APIRequestContext} */
let gateway;
let token = "";
const cspViolations = [];

async function expectAxeClean(label) {
  await page.mouse.move(0, 0);
  await page.waitForTimeout(400);
  const results = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
  const summary = results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
  expect(summary, `axe violations on ${label}`).toEqual([]);
}

function callGateway(bearer) {
  return gateway.get(`${BASE_PATH}/`, { headers: bearer ? { Authorization: `Bearer ${bearer}` } : {} });
}

test.describe.serial("gateway API tokens", () => {
  test.beforeAll(async ({ browser }) => {
    const context = await browser.newContext();
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: process.env.E2E_BASE_URL });
    page = await context.newPage();
    await trackCspViolations(page, cspViolations);
    gateway = await playwrightRequest.newContext({ baseURL: gatewayUrl(), ignoreHTTPSErrors: true });
  });

  test.afterAll(async () => {
    await gateway?.dispose();
  });

  test("set up: sign in and add an API to put in the token", async () => {
    expect(NEW_PASSWORD, "E2E_ADMIN_NEW_PASSWORD must be set (e2e/run.sh sets it)").toBeTruthy();
    await page.goto("/login");
    await signIn(page, ADMIN, NEW_PASSWORD);
    await page.waitForURL((url) => !url.pathname.startsWith("/login"));
    const me = await (await page.request.get("/api/auth/me")).json();
    const res = await page.request.post("/api/apis", {
      headers: HEADERS,
      data: {
        organizationId: me.user.organizationId,
        name: API_NAME,
        basePath: BASE_PATH,
        targetUrl: "https://example.com",
        isPublic: false,
        alwaysOn: true,
      },
    });
    expect(res.status(), await res.text()).toBe(201);
  });

  test("without a token the gateway refuses the private API", async () => {
    const res = await callGateway();
    expect(res.status()).toBe(401);
    expect((await res.json()).code).toBe("AUTH_REQUIRED");
  });

  test("create a token in the UI; the secret is shown once and can be copied", async () => {
    await page.getByRole("link", { name: "API tokens" }).click();
    await expect(page).toHaveURL(/\/tokens$/);
    await expect(page.getByRole("heading", { level: 1, name: "API tokens" })).toBeVisible();
    await expectAxeClean("tokens page");

    await page.getByRole("button", { name: "New token" }).click();
    const dialog = page.getByRole("dialog", { name: "New API token" });
    await expect(dialog).toBeVisible();

    // Client check: no API chosen.
    await dialog.getByLabel("Name").fill(TOKEN_NAME);
    await dialog.getByRole("button", { name: "Create token" }).click();
    await expect(dialog.getByRole("alert")).toHaveText("Choose at least one API");
    await expectAxeClean("create token dialog with an error");

    await dialog.getByRole("checkbox", { name: new RegExp(API_NAME) }).check();
    await expect(dialog.getByLabel("Expires in")).toHaveValue("30");
    await dialog.getByRole("button", { name: "Create token" }).click();

    const created = page.getByRole("dialog", { name: "Token created" });
    await expect(created).toBeVisible();
    const field = created.getByLabel("Your new token");
    token = await field.inputValue();
    expect(token).toMatch(/^amgw_[0-9a-f]{12}_[A-Za-z0-9_-]{43}$/);
    await expect(created.getByText(/shown only once/)).toBeVisible();
    // The expiry shows as local yyyy-MM-dd HH:mm:ss, never a locale format.
    await expect(created.getByText(/Expires \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} /)).toBeVisible();

    await created.getByRole("button", { name: "Copy token" }).click();
    await expect(created.getByRole("status")).toHaveText(/Token copied|Copy failed/);
    if (/Token copied/.test(await created.getByRole("status").innerText())) {
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(token);
    }
    await expectAxeClean("token created dialog");

    await created.getByRole("button", { name: "Done" }).click();
    await expect(created).toBeHidden();
    // Gone from the page once the dialog is closed.
    expect(await page.content()).not.toContain(token.slice(18));

    const table = page.getByRole("table", { name: "My API tokens" });
    const row = table.getByRole("row").filter({ hasText: TOKEN_NAME });
    await expect(row).toContainText(token.slice(0, 17));
    await expect(row).toContainText("active");
    await expect(row).toContainText(API_NAME);
    const text = await table.innerText();
    expect(text).not.toMatch(/\b\d{1,2}\/\d{1,2}\/\d{4}\b/);
    expect(text).not.toMatch(/\b(AM|PM)\b/);

    // The list API never returns the secret.
    const mine = await page.request.get("/api/tokens/mine");
    expect(await mine.text()).not.toContain(token.slice(18));
  });

  test("the token calls the gateway (200)", async () => {
    const res = await callGateway(token);
    expect(res.status(), `gateway answered ${res.status()} (the upstream is https://example.com)`).toBe(200);
  });

  test("a gateway token is not an admin credential", async () => {
    const admin = await playwrightRequest.newContext({ baseURL: process.env.E2E_BASE_URL, ignoreHTTPSErrors: true });
    try {
      const res = await admin.get("/api/auth/me", { headers: { Authorization: `Bearer ${token}`, ...HEADERS } });
      expect(res.status()).toBe(401);
    } finally {
      await admin.dispose();
    }
  });

  test("revoke it in the UI; the gateway then answers 401", async () => {
    await page.reload();
    const row = page.getByRole("table", { name: "My API tokens" }).getByRole("row").filter({ hasText: TOKEN_NAME });
    page.once("dialog", (d) => d.accept());
    await row.getByRole("button", { name: /Revoke/ }).click();
    await expect(row).toContainText("revoked");
    await expect(row.getByRole("button", { name: /Revoke/ })).toHaveCount(0);

    const res = await callGateway(token);
    expect(res.status()).toBe(401);
    expect((await res.json()).code).toBe("TOKEN_REVOKED");
  });

  test("no CSP or Trusted Types violations or page errors, Copy button included", async () => {
    await page.waitForTimeout(1000);
    expect(cspViolations).toEqual([]);
  });
});
