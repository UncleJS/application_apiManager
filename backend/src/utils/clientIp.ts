// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
function normalizePeer(peer?: string): string {
  if (!peer) {
    return "";
  }
  return peer.startsWith("::ffff:") ? peer.slice(7) : peer;
}

function isLoopback(peer: string): boolean {
  return peer === "127.0.0.1" || peer === "::1";
}

/**
 * The client address for logs and rate limits. X-Forwarded-For is trusted only
 * when the peer is loopback (the in-pod Caddy), and then only its LAST hop: that
 * is the one Caddy appended. Earlier hops are client-supplied and ignored.
 */
export function clientIpFrom(peer: string | undefined, forwardedFor: string | string[] | undefined): string {
  const remote = normalizePeer(peer);
  const header = Array.isArray(forwardedFor) ? forwardedFor.join(",") : forwardedFor;
  if (isLoopback(remote) && header) {
    const hops = header.split(",").map((hop) => hop.trim()).filter(Boolean);
    const trustedHop = hops[hops.length - 1];
    if (trustedHop) {
      return trustedHop.slice(0, 64);
    }
  }
  return remote || "unknown";
}

/** Expands an IPv6 literal to 8 hex groups, or returns null when it is not one. */
function ipv6Groups(address: string): string[] | null {
  const bare = address.replace(/^\[|\]$/g, "").split("%")[0].toLowerCase();
  if (!bare.includes(":") || !/^[0-9a-f:.]+$/.test(bare)) {
    return null;
  }
  const halves = bare.split("::");
  if (halves.length > 2) {
    return null;
  }
  const toGroups = (part: string): string[] | null => {
    if (!part) {
      return [];
    }
    const groups: string[] = [];
    for (const piece of part.split(":")) {
      if (piece.includes(".")) {
        const octets = piece.split(".").map((octet) => Number.parseInt(octet, 10));
        if (octets.length !== 4 || octets.some((octet) => !(octet >= 0 && octet <= 255))) {
          return null;
        }
        groups.push(((octets[0] << 8) | octets[1]).toString(16), ((octets[2] << 8) | octets[3]).toString(16));
      } else if (/^[0-9a-f]{1,4}$/.test(piece)) {
        groups.push(piece);
      } else {
        return null;
      }
    }
    return groups;
  };
  const head = toGroups(halves[0]);
  const tail = halves.length === 2 ? toGroups(halves[1]) : [];
  if (!head || !tail) {
    return null;
  }
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) {
    return null;
  }
  return [...head, ...Array<string>(missing).fill("0"), ...tail].map((group) => group.padStart(4, "0"));
}

/**
 * The key a client address is limited under. IPv4 (and IPv4-mapped IPv6) stays
 * as is; native IPv6 is grouped by its /64, since one host usually owns a whole
 * /64 and could otherwise rotate through endless addresses.
 */
export function ipLimitKey(address: string): string {
  const groups = ipv6Groups(address);
  if (!groups) {
    return address;
  }
  if (groups.slice(0, 5).every((group) => group === "0000") && groups[5] === "ffff") {
    const high = Number.parseInt(groups[6], 16);
    const low = Number.parseInt(groups[7], 16);
    return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  }
  return `${groups.slice(0, 4).join(":")}::/64`;
}
