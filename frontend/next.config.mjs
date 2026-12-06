// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
/** @type {import('next').NextConfig} */
const nextConfig = {
  output: "standalone",
  // No "X-Powered-By: Next.js".
  poweredByHeader: false,
  // `next dev` only (scripts/dev.sh --ui, behind Caddy at admin.localhost):
  // lets the dev server's HMR socket and /_next/* dev resources be used from
  // that host. Ignored by `next build` / `next start`.
  allowedDevOrigins: ["admin.localhost"]
};

export default nextConfig;
