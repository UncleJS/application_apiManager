// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = { title: "Page not found" };

const PRIMARY_LINK =
  "btn-primary inline-flex h-9 items-center justify-center rounded-md bg-primary px-4 text-sm font-semibold text-primary-foreground transition-colors hover:bg-primary-hover hover:text-primary-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/**
 * Our own 404, styled with classes only: Next's built-in one uses inline
 * style attributes, which the CSP (style-src without 'unsafe-inline') blocks.
 */
export default function NotFound() {
  return (
    <main id="main" className="flex flex-1 items-center justify-center bg-background p-6">
      <div className="w-full max-w-md rounded-lg border border-border bg-card p-8 text-center text-card-foreground">
        <p className="text-sm font-semibold text-foreground/70">404</p>
        <h1 className="mt-2 text-2xl font-bold">Page not found</h1>
        <p className="mt-3 text-sm text-foreground/80">The page you asked for does not exist or has moved.</p>
        <Link href="/apis" className={`${PRIMARY_LINK} mt-6`}>
          Go to APIs
        </Link>
      </div>
    </main>
  );
}
