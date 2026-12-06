import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  // Each route sets its own title ("APIs | API Manager", ...).
  title: { default: "API Manager", template: "%s | API Manager" },
  description: "API Manager Admin UI",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="dark">
      <body className="bg-background text-foreground antialiased">{children}</body>
    </html>
  );
}
