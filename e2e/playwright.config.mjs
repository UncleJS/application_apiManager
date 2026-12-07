// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
// Playwright config for the e2e suite. Run it with e2e/run.sh, which starts a
// throwaway Playwright container inside the app's pod.
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  testMatch: /.*\.spec\.mjs$/,
  // One install, one bootstrap admin: the specs change shared state in order.
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 90_000,
  reporter: [["list"]],
  use: {
    baseURL: process.env.E2E_BASE_URL,
    // Caddy's internal CA is not trusted inside the container.
    ignoreHTTPSErrors: true,
    // en-US and a non-UTC zone, so any locale date format would show up.
    locale: "en-US",
    timezoneId: "America/New_York",
    trace: "off",
    launchOptions: {
      // CSP report uploads (report-uri, see helpers.mjs) go to the same
      // untrusted-CA origin, so e2e/run.sh can find them in the frontend log.
      args: ["--ignore-certificate-errors"],
    },
  },
});
