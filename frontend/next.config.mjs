// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
/** @type {import('next').NextConfig} */
const nextConfig = {
  output: "standalone",
  // No "X-Powered-By: Next.js".
  poweredByHeader: false
};

export default nextConfig;
