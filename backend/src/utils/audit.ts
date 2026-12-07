// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
export function sanitizeAuditMetadata(metadata?: Record<string, unknown>): Record<string, unknown> {
  if (!metadata) {
    return {};
  }

  const sanitized = { ...metadata };
  for (const key of Object.keys(sanitized)) {
    const lower = key.toLowerCase();
    // "token" itself would be a gateway token secret; tokenId/tokenPrefix are fine.
    if (lower.includes("password") || lower.includes("secret") || lower === "token") {
      sanitized[key] = "[REDACTED]";
    }
  }

  return sanitized;
}
