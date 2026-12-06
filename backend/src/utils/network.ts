// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import dns from "node:dns/promises";
import net from "node:net";
import { config } from "../config";

/**
 * SSRF guard for proxy targets. A target is refused when its host is a local,
 * private, reserved or special-purpose address, a non-DNS numeric form, one of
 * the app's own hostnames, or a DNS name that resolves to any refused address.
 */

const FORBIDDEN_HOSTNAMES = new Set([
  "localhost",
  "metadata.google.internal"
]);

function normalizeHost(host: string): string {
  let value = host.trim().toLowerCase().replace(/\.$/, "");
  // URL.hostname keeps the brackets of an IPv6 literal: "[::1]".
  if (value.startsWith("[") && value.endsWith("]")) {
    value = value.slice(1, -1);
  }
  return value;
}

function ipv4ToNumber(ip: string): number {
  return ip.split(".").reduce((acc, part) => ((acc * 256) + Number.parseInt(part, 10)) >>> 0, 0);
}

function isIpv4InCidr(value: number, network: string, prefix: number): boolean {
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return ((value & mask) >>> 0) === ((ipv4ToNumber(network) & mask) >>> 0);
}

// IANA special-purpose IPv4 ranges a proxy must never reach.
const FORBIDDEN_IPV4_CIDRS: [string, number][] = [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4] // reserved, includes 255.255.255.255 broadcast
];

function isForbiddenIpv4Number(value: number): boolean {
  return FORBIDDEN_IPV4_CIDRS.some(([network, prefix]) => isIpv4InCidr(value, network, prefix));
}

function isForbiddenIpv4(ip: string): boolean {
  return isForbiddenIpv4Number(ipv4ToNumber(ip));
}

/** Parse an IPv6 literal into its eight 16-bit groups, or null. */
export function parseIpv6(input: string): number[] | null {
  let ip = normalizeHost(input);
  const zone = ip.indexOf("%");
  if (zone !== -1) {
    ip = ip.slice(0, zone);
  }
  if (net.isIP(ip) !== 6) {
    return null;
  }
  // A dotted IPv4 tail ("::ffff:127.0.0.1") becomes two hex groups.
  const tail = ip.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (tail) {
    const v4 = ipv4ToNumber(tail[1]);
    ip = `${ip.slice(0, -tail[1].length)}${(v4 >>> 16).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }
  let groups: string[];
  if (ip.includes("::")) {
    const [left, right] = ip.split("::");
    const leftParts = left ? left.split(":") : [];
    const rightParts = right ? right.split(":") : [];
    const missing = 8 - (leftParts.length + rightParts.length);
    groups = [...leftParts, ...Array.from({ length: missing }, () => "0"), ...rightParts];
  } else {
    groups = ip.split(":");
  }
  if (groups.length !== 8) {
    return null;
  }
  const values = groups.map((group) => Number.parseInt(group || "0", 16));
  return values.some((value) => Number.isNaN(value) || value < 0 || value > 0xffff) ? null : values;
}

function embeddedIpv4(groups: number[], index: number): number {
  return ((groups[index] << 16) >>> 0) + groups[index + 1];
}

function isForbiddenIpv6(ip: string): boolean {
  const g = parseIpv6(ip);
  if (!g) {
    // Unparsable: refuse rather than guess.
    return true;
  }
  const zeroUpTo = (count: number) => g.slice(0, count).every((value) => value === 0);

  // ::ffff:0:0/96 IPv4-mapped: judge the IPv4 address it carries.
  if (zeroUpTo(5) && g[5] === 0xffff) {
    return isForbiddenIpv4Number(embeddedIpv4(g, 6));
  }
  // ::/96 IPv4-compatible (deprecated), including :: and ::1.
  if (zeroUpTo(6)) {
    return true;
  }
  // ::ffff:0:0:0/96 IPv4-translated (SIIT).
  if (zeroUpTo(4) && g[4] === 0xffff && g[5] === 0) {
    return true;
  }
  // 64:ff9b::/96 NAT64 and 64:ff9b:1::/48 local-use NAT64: reach IPv4 through a translator.
  if (g[0] === 0x64 && g[1] === 0xff9b) {
    return true;
  }
  // 100::/64 discard-only.
  if (g[0] === 0x100 && g[1] === 0 && g[2] === 0 && g[3] === 0) {
    return true;
  }
  // 2001::/32 Teredo (embeds an IPv4 address) and 2001:db8::/32 documentation.
  if (g[0] === 0x2001 && (g[1] === 0 || g[1] === 0xdb8)) {
    return true;
  }
  // 2002::/16 6to4 (embeds an IPv4 address).
  if (g[0] === 0x2002) {
    return true;
  }
  // fc00::/7 unique local.
  if ((g[0] & 0xfe00) === 0xfc00) {
    return true;
  }
  // fe80::/10 link-local and fec0::/10 deprecated site-local.
  if ((g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0) {
    return true;
  }
  // ff00::/8 multicast.
  if ((g[0] & 0xff00) === 0xff00) {
    return true;
  }
  return false;
}

/** Decimal, hex, octal, and shortened numeric hosts are not DNS names. */
export function isNonDnsHostForm(hostname: string): boolean {
  const host = normalizeHost(hostname);
  if (!host) {
    return true;
  }

  const ipVersion = net.isIP(host);
  if (ipVersion === 4) {
    return host.split(".").some((part) => part.length > 1 && part.startsWith("0"));
  }
  if (ipVersion === 6) {
    return false;
  }

  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) {
    return true;
  }

  return /^[\d.]+$/.test(host);
}

export function isForbiddenIpAddress(host: string): boolean {
  const value = normalizeHost(host);
  const ipVersion = net.isIP(value.split("%")[0]);
  if (ipVersion === 4) {
    return isForbiddenIpv4(value);
  }
  if (ipVersion === 6) {
    return isForbiddenIpv6(value);
  }
  return false;
}

/** The app's own hostnames (admin UI and gateway), which a target must never be. */
export function configuredSelfHostnames(cfg: { adminOrigin: string; gatewayOrigin?: string } = config): string[] {
  const hosts: string[] = [];
  for (const origin of [cfg.adminOrigin, cfg.gatewayOrigin]) {
    if (!origin) {
      continue;
    }
    try {
      hosts.push(normalizeHost(new URL(origin).hostname));
    } catch {
      // validateConfig reports malformed origins at startup.
    }
  }
  return hosts;
}

export function isForbiddenHostname(hostname: string, selfHostnames: readonly string[] = []): boolean {
  const normalized = normalizeHost(hostname);
  return (
    FORBIDDEN_HOSTNAMES.has(normalized) ||
    normalized.endsWith(".localhost") ||
    normalized.endsWith(".internal") ||
    selfHostnames.includes(normalized)
  );
}

export type SafeTarget = { ok: true; address: string; family: 4 | 6 };

export type SafeTargetOptions = {
  /** Hostnames of this deployment; defaults to the admin and gateway origins. */
  selfHostnames?: readonly string[];
  /** DNS resolver, injectable for tests. */
  lookup?: (hostname: string) => Promise<{ address: string; family: number }[]>;
};

const defaultLookup = (hostname: string) => dns.lookup(hostname, { all: true, verbatim: true });

export async function assertSafeTargetUrl(
  targetUrl: string,
  options: SafeTargetOptions = {}
): Promise<SafeTarget | { ok: false; message: string }> {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return { ok: false, message: "Target URL must be a valid absolute URL" };
  }

  if (!["http:", "https:"].includes(parsed.protocol)) {
    return { ok: false, message: "Target URL must use http or https" };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, message: "Target URL must not include embedded credentials" };
  }

  const hostname = normalizeHost(parsed.hostname);
  if (!hostname) {
    return { ok: false, message: "Target URL hostname is required" };
  }

  const selfHostnames = options.selfHostnames ?? configuredSelfHostnames();
  if (isNonDnsHostForm(hostname) || isForbiddenHostname(hostname, selfHostnames) || isForbiddenIpAddress(hostname)) {
    return { ok: false, message: "Target URL points to a forbidden private or local address" };
  }

  // An IP literal needs no lookup (and must not be sent to the resolver with brackets).
  const literal = net.isIP(hostname);
  if (literal) {
    return { ok: true, address: hostname, family: literal === 6 ? 6 : 4 };
  }

  try {
    const records = await (options.lookup ?? defaultLookup)(hostname);
    if (records.length === 0) {
      return { ok: false, message: "Target URL hostname could not be resolved" };
    }
    if (records.some((record) => isForbiddenIpAddress(record.address))) {
      return { ok: false, message: "Target URL resolves to a forbidden private or local address" };
    }
    const chosen = records[0];
    const family = chosen.family === 6 ? 6 : 4;
    return { ok: true, address: chosen.address, family };
  } catch {
    return { ok: false, message: "Target URL hostname could not be resolved safely" };
  }
}
