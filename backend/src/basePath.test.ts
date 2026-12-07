// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { describe, expect, test } from "bun:test";
import {
  basePathCandidates,
  basePathsOverlap,
  findCrossOrgOverlaps,
  hasCrossOrgConflict,
  selectGatewayMatch,
  pathMatchesBasePath,
  pickLongestMatch
} from "./basePath";

describe("pathMatchesBasePath", () => {
  test("exact path and sub-paths match", () => {
    expect(pathMatchesBasePath("/acme/orders", "/acme/orders")).toBe(true);
    expect(pathMatchesBasePath("/acme/orders/1", "/acme/orders")).toBe(true);
    expect(pathMatchesBasePath("/acme/orders/", "/acme/orders")).toBe(true);
  });

  test("a sibling that only shares a string prefix does not match", () => {
    expect(pathMatchesBasePath("/acme/orders-v2", "/acme/orders")).toBe(false);
    expect(pathMatchesBasePath("/acme/ordersX/1", "/acme/orders")).toBe(false);
  });

  test("matching is case-sensitive", () => {
    expect(pathMatchesBasePath("/ACME/orders", "/acme/orders")).toBe(false);
    expect(pathMatchesBasePath("/acme/Orders/1", "/acme/orders")).toBe(false);
  });

  test("_ and % are literal characters, not wildcards", () => {
    expect(pathMatchesBasePath("/acme/myXapi/1", "/acme/my_api")).toBe(false);
    expect(pathMatchesBasePath("/acme/my_api/1", "/acme/my_api")).toBe(true);
    expect(pathMatchesBasePath("/acme/anything", "/acme/%")).toBe(false);
  });
});

describe("basePathCandidates", () => {
  test("lists the path and each parent, longest first", () => {
    expect(basePathCandidates("/a/b/c")).toEqual(["/a/b/c", "/a/b", "/a"]);
  });

  test("a trailing slash yields the path without it as a candidate", () => {
    expect(basePathCandidates("/acme/orders/")).toEqual(["/acme/orders/", "/acme/orders", "/acme"]);
  });

  test("root and empty segments are never candidates", () => {
    expect(basePathCandidates("/")).toEqual([]);
    expect(basePathCandidates("//x")).toEqual(["//x"]);
  });

  test("prefixes longer than the column (200) are skipped", () => {
    const long = `/a/${"x".repeat(300)}/tail`;
    expect(basePathCandidates(long)).toEqual(["/a"]);
  });
});

describe("pickLongestMatch", () => {
  const rows = [
    { id: 1, base_path: "/acme" },
    { id: 2, base_path: "/acme/orders" },
    { id: 3, base_path: "/acme/orders/v2" }
  ];

  test("the longest exact match wins", () => {
    expect(pickLongestMatch("/acme/orders/v2/x", rows)?.id).toBe(3);
    expect(pickLongestMatch("/acme/orders/1", rows)?.id).toBe(2);
    expect(pickLongestMatch("/acme/other", rows)?.id).toBe(1);
  });

  test("rows returned by a case-insensitive collation are filtered out", () => {
    expect(pickLongestMatch("/ACME/orders", [{ id: 9, base_path: "/acme/orders" }])).toBeNull();
  });
});

describe("cross-org ownership", () => {
  const existing = [
    { id: 1, organization_id: 10, base_path: "/acme/orders" },
    { id: 2, organization_id: 20, base_path: "/globex/billing" }
  ];

  test("overlap: equal, child, parent, ignoring case", () => {
    expect(basePathsOverlap("/acme/orders", "/acme/orders")).toBe(true);
    expect(basePathsOverlap("/acme/orders/v1", "/acme/orders")).toBe(true);
    expect(basePathsOverlap("/acme", "/acme/orders")).toBe(true);
    expect(basePathsOverlap("/ACME/Orders", "/acme/orders")).toBe(true);
    expect(basePathsOverlap("/acme/orders-v2", "/acme/orders")).toBe(false);
  });

  test("another org cannot take an equal, nested or parent path", () => {
    expect(hasCrossOrgConflict("/acme/orders", 20, existing)).toBe(true);
    expect(hasCrossOrgConflict("/acme/orders/v1", 20, existing)).toBe(true);
    expect(hasCrossOrgConflict("/acme", 20, existing)).toBe(true);
    expect(hasCrossOrgConflict("/Acme/Orders/v1", 20, existing)).toBe(true);
  });

  test("the owning org may nest; unrelated paths are fine", () => {
    expect(hasCrossOrgConflict("/acme/orders/v2", 10, existing)).toBe(false);
    expect(hasCrossOrgConflict("/globex/new", 20, existing)).toBe(false);
    expect(hasCrossOrgConflict("/acme/orders-v2", 20, existing)).toBe(false);
  });

  test("the API being updated is excluded from its own check", () => {
    expect(hasCrossOrgConflict("/acme/orders", 20, existing, 1)).toBe(false);
  });
});

describe("findCrossOrgOverlaps", () => {
  test("lists each cross-org pair once, shorter path as outer", () => {
    const rows = [
      { id: 1, organization_id: 10, base_path: "/acme/orders/v1" },
      { id: 2, organization_id: 20, base_path: "/acme/orders" },
      { id: 3, organization_id: 10, base_path: "/acme/orders/v2" },
      { id: 4, organization_id: 30, base_path: "/Acme/Orders" },
      { id: 5, organization_id: 10, base_path: "/acme/other" }
    ];
    const pairs = findCrossOrgOverlaps(rows).map((p) => [p.outer.id, p.inner.id]);
    expect(pairs).toEqual([[2, 1], [4, 1], [2, 3], [2, 4], [4, 3]]);
  });

  test("same-org nesting is not reported", () => {
    expect(
      findCrossOrgOverlaps([
        { id: 1, organization_id: 10, base_path: "/acme" },
        { id: 2, organization_id: 10, base_path: "/acme/orders" }
      ])
    ).toEqual([]);
  });
});

describe("selectGatewayMatch", () => {
  const rows = [
    { id: 1, organization_id: 10, base_path: "/acme" },
    { id: 2, organization_id: 10, base_path: "/acme/orders" },
    { id: 3, organization_id: 20, base_path: "/acme/orders/v1" }
  ];

  test("longest match, no conflict when every matching ancestor shares its org", () => {
    expect(selectGatewayMatch("/acme/orders/2", rows)).toEqual({ match: rows[1], conflict: null });
    expect(selectGatewayMatch("/nope", rows)).toEqual({ match: null, conflict: null });
  });

  test("a foreign longest match under another org's ancestor is a conflict, outermost owner reported", () => {
    expect(selectGatewayMatch("/acme/orders/v1/x", rows)).toEqual({ match: rows[2], conflict: rows[0] });
  });
});
