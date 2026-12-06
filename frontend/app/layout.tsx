// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import type { Metadata } from "next";
import { headers } from "next/headers";
import { THEME_PRE_PAINT_SCRIPT, TRUSTED_TYPES_POLICY_SCRIPT } from "@/lib/theme";
import SiteFooter from "@/components/SiteFooter";
import "./globals.css";

export const metadata: Metadata = {
  // Each route sets its own title ("APIs | API Manager", ...).
  title: { default: "API Manager", template: "%s | API Manager" },
  description: "API Manager Admin UI",
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // proxy.ts sets a fresh CSP nonce per request. Reading it makes every page
  // render per request, which the nonce needs (a static page would reuse one).
  const nonce = (await headers()).get("x-nonce") ?? undefined;

  return (
    // Dark is the default; the pre-paint script switches to a saved choice
    // before first paint, so the server markup and the DOM can differ here.
    <html lang="en" data-theme="dark" suppressHydrationWarning>
      <head>
        <meta name="color-scheme" content="dark light" />
        <script
          nonce={nonce}
          dangerouslySetInnerHTML={{ __html: `${TRUSTED_TYPES_POLICY_SCRIPT}\n${THEME_PRE_PAINT_SCRIPT}` }}
        />
      </head>
      <body className="flex min-h-screen flex-col bg-background text-foreground antialiased">
        {children}
        <SiteFooter />
      </body>
    </html>
  );
}
