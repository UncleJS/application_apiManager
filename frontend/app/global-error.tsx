// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
"use client";

import SiteFooter from "@/components/SiteFooter";
import "./globals.css";

/**
 * Last-resort error page, used when the root layout itself fails. It replaces
 * that layout, so it renders its own <html> and <body>. Styled with classes
 * only: Next's built-in one uses inline style attributes, which the CSP
 * blocks. Dark theme (the default); the saved theme script lives in the
 * layout this page replaces.
 */
export default function GlobalError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <html lang="en" data-theme="dark">
      <head>
        <title>Something went wrong | API Manager</title>
        <meta name="color-scheme" content="dark light" />
      </head>
      <body className="flex min-h-screen flex-col bg-background text-foreground antialiased">
        <main id="main" className="flex flex-1 items-center justify-center p-6">
          <div role="alert" className="w-full max-w-md rounded-lg border border-border bg-card p-8 text-center text-card-foreground">
            <h1 className="text-2xl font-bold">Something went wrong</h1>
            <p className="mt-3 text-sm text-foreground/80">The page could not be shown. Try again, or reload the page.</p>
            <button
              type="button"
              onClick={() => reset()}
              className="btn-primary mt-6 inline-flex h-9 items-center justify-center rounded-md bg-primary px-4 text-sm font-semibold text-primary-foreground transition-colors hover:bg-primary-hover hover:text-primary-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              Try again
            </button>
          </div>
        </main>
        <SiteFooter />
      </body>
    </html>
  );
}
