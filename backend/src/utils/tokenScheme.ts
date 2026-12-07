// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
// Every gateway API token starts with this scheme; session tokens never do
// (generateSessionToken). It tells the two kinds apart before any lookup, so
// one kind can never be accepted where the other is expected.
export const GATEWAY_TOKEN_SCHEME = "amgw_";

/** True when a bearer value is meant as a gateway token (it may still be malformed). */
export function isGatewayTokenFormat(token: string): boolean {
  return token.startsWith(GATEWAY_TOKEN_SCHEME);
}
