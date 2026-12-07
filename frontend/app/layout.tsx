// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import type { Metadata } from "next";
import { headers } from "next/headers";
import { THEME_PRE_PAINT_SCRIPT } from "@/lib/theme";
import { trustedTypesPolicyScript } from "@/lib/trustedTypes";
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
        {/* The Trusted Types default policy must exist before any script assigns a script URL.
            When the layout remounts on the client, React writes this script with innerHTML;
            the policy lets exactly this text through (lib/trustedTypes.ts). */}
        <script
          nonce={nonce}
          dangerouslySetInnerHTML={{ __html: `${trustedTypesPolicyScript()}\n${THEME_PRE_PAINT_SCRIPT}` }}
        />
      </head>
      <body className="flex min-h-screen flex-col bg-background text-foreground antialiased">
        {children}
        <SiteFooter />
      </body>
    </html>
  );
}
