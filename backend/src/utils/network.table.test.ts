// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { describe, expect, test } from "bun:test";
import { assertSafeTargetUrl, configuredSelfHostnames, isForbiddenHostname, isForbiddenIpAddress } from "./network";

describe("forbidden address table", () => {
  const forbidden: [string, string][] = [
    ["0.0.0.0", "this network"],
    ["10.1.2.3", "private"],
    ["100.64.0.1", "carrier-grade NAT"],
    ["100.127.255.254", "carrier-grade NAT, top"],
    ["127.0.0.1", "loopback"],
    ["169.254.169.254", "cloud metadata"],
    ["172.16.0.1", "private"],
    ["192.0.0.8", "IETF protocol"],
    ["192.0.2.1", "TEST-NET-1"],
    ["192.88.99.1", "6to4 relay"],
    ["192.168.0.1", "private"],
    ["198.18.0.1", "benchmarking"],
    ["198.19.255.255", "benchmarking, top"],
    ["198.51.100.7", "TEST-NET-2"],
    ["203.0.113.9", "TEST-NET-3"],
    ["224.0.0.1", "multicast"],
    ["239.255.255.250", "multicast SSDP"],
    ["240.0.0.1", "reserved"],
    ["255.255.255.255", "broadcast"],
    ["::", "unspecified"],
    ["::1", "loopback"],
    ["[::1]", "bracketed loopback"],
    ["::ffff:127.0.0.1", "mapped loopback, dotted"],
    ["::ffff:7f00:1", "mapped loopback, hex"],
    ["[::ffff:a9fe:a9fe]", "mapped metadata, bracketed hex"],
    ["::ffff:10.0.0.1", "mapped private"],
    ["::127.0.0.1", "IPv4-compatible"],
    ["::808:808", "IPv4-compatible public"],
    ["::ffff:0:808:808", "IPv4-translated"],
    ["64:ff9b::7f00:1", "NAT64"],
    ["64:ff9b::808:808", "NAT64 to a public address"],
    ["64:ff9b:1::1", "local-use NAT64"],
    ["100::1", "discard-only"],
    ["2001::1", "Teredo"],
    ["2001:db8::1", "documentation"],
    ["2002:7f00:1::", "6to4"],
    ["fc00::1", "unique local"],
    ["fd12:3456::1", "unique local"],
    ["fe80::1", "link-local"],
    ["fe80::1%eth0", "link-local with zone"],
    ["fec0::1", "site-local"],
    ["ff02::1", "multicast"]
  ];
  test.each(forbidden)("%s is refused (%s)", (address) => {
    expect(isForbiddenIpAddress(address)).toBe(true);
  });

  const allowed: [string, string][] = [
    ["8.8.8.8", "public"],
    ["93.184.215.14", "public"],
    ["100.128.0.1", "just above CGNAT"],
    ["198.20.0.1", "just above benchmarking"],
    ["223.255.255.255", "just below multicast"],
    ["::ffff:8.8.8.8", "mapped public"],
    ["2606:4700:4700::1111", "public IPv6"],
    ["[2606:4700:4700::1111]", "public IPv6, bracketed"]
  ];
  test.each(allowed)("%s is allowed (%s)", (address) => {
    expect(isForbiddenIpAddress(address)).toBe(false);
  });
});

describe("assertSafeTargetUrl", () => {
  const SELF = ["admin.example.com", "gw.example.com"];
  const publicLookup = async () => [{ address: "93.184.215.14", family: 4 }];

  const refusedUrls: [string, string][] = [
    ["http://[::1]:8080/", "bracketed IPv6 loopback"],
    ["http://[::ffff:127.0.0.1]/", "mapped loopback (URL turns it into hex)"],
    ["http://[64:ff9b::a9fe:a9fe]/", "NAT64 metadata"],
    ["http://[2002:a9fe:a9fe::]/", "6to4 metadata"],
    ["http://100.64.1.1/", "CGNAT"],
    ["http://224.0.0.1/", "multicast"],
    ["http://240.1.2.3/", "reserved"],
    ["http://0x7f.1/", "hex short form"],
    ["http://017700000001/", "octal"],
    ["http://localhost/", "localhost"],
    ["http://api.localhost/", "*.localhost"],
    ["http://admin.example.com/", "own admin host"],
    ["https://GW.example.com./x", "own gateway host, mixed case with trailing dot"],
    ["ftp://example.org/", "scheme"],
    ["http://user:pw@example.org/", "credentials"]
  ];
  test.each(refusedUrls)("%s is refused (%s)", async (url) => {
    const result = await assertSafeTargetUrl(url, { selfHostnames: SELF, lookup: publicLookup });
    expect(result.ok).toBe(false);
  });

  test("a public IPv6 literal is allowed without a DNS lookup", async () => {
    let lookups = 0;
    const result = await assertSafeTargetUrl("https://[2606:4700:4700::1111]/", {
      selfHostnames: SELF,
      lookup: async () => {
        lookups += 1;
        return [];
      }
    });
    expect(result).toEqual({ ok: true, address: "2606:4700:4700::1111", family: 6 });
    expect(lookups).toBe(0);
  });

  test("a name that resolves to any forbidden address is refused", async () => {
    const result = await assertSafeTargetUrl("https://rebind.example.org/", {
      selfHostnames: SELF,
      lookup: async () => [
        { address: "93.184.215.14", family: 4 },
        { address: "::ffff:169.254.169.254", family: 6 }
      ]
    });
    expect(result.ok).toBe(false);
  });

  test("a name that resolves to public addresses is allowed", async () => {
    const result = await assertSafeTargetUrl("https://example.org/", { selfHostnames: SELF, lookup: publicLookup });
    expect(result.ok).toBe(true);
  });

  test("own hostnames come from the admin and gateway origins", () => {
    expect(configuredSelfHostnames({ adminOrigin: "https://admin.example.com:4100", gatewayOrigin: "https://GW.example.com" }))
      .toEqual(["admin.example.com", "gw.example.com"]);
    expect(isForbiddenHostname("gw.example.com", ["gw.example.com"])).toBe(true);
    expect(isForbiddenHostname("example.com", ["gw.example.com"])).toBe(false);
  });
});
