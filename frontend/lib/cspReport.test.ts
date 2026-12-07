// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { describe, expect, test } from "bun:test";
import { createLogLimiter, formatReportLog, readCappedBody, safeBlocked, safeDirective, summarizeReport } from "./cspReport";

describe("CSP report sanitising", () => {
  test("directives must be plain names", () => {
    expect(safeDirective("script-src-elem")).toBe("script-src-elem");
    expect(safeDirective("script-src\ncsp-violation enforce directive=FORGED")).toBe("-");
    expect(safeDirective("Script-Src")).toBe("-");
    expect(safeDirective("a".repeat(41))).toBe("-");
    expect(safeDirective(42)).toBe("-");
  });

  test("blocked values become an http(s) origin or a known keyword", () => {
    expect(safeBlocked("https://x.example/a.js?q=secret")).toBe("https://x.example");
    expect(safeBlocked("http://127.0.0.1:8080/p")).toBe("http://127.0.0.1:8080");
    expect(safeBlocked("inline")).toBe("inline");
    expect(safeBlocked("trusted-types-sink")).toBe("trusted-types-sink");
    expect(safeBlocked("data:text/html,<script>x</script>")).toBe("data");
    expect(safeBlocked("javascript:alert(1)")).toBe("-");
    expect(safeBlocked("x\ncsp-violation enforce directive=FORGED")).toBe("-");
    expect(safeBlocked("https://a.example\n/FORGED")).toBe("https://a.example");
    expect(safeBlocked("")).toBe("-");
  });

  test("a hostile report yields one clean line", () => {
    const s = summarizeReport({
      "csp-report": {
        "effective-directive": "script-src\r\ncsp-violation enforce directive=FORGED",
        "blocked-uri": "evil\nFORGED",
        disposition: "enforce\nFORGED",
      },
    });
    expect(s).not.toBeNull();
    const line = formatReportLog(s!);
    expect(line).toBe("csp-violation enforce directive=- blocked=-");
    expect(line).not.toMatch(/[\r\n]/);
  });

  test("reads the Reporting API shape", () => {
    expect(summarizeReport({ type: "csp-violation", body: { effectiveDirective: "img-src", blockedURL: "https://i.example/x.png", disposition: "report" } }))
      .toEqual({ directive: "img-src", blocked: "https://i.example", disposition: "report-only" });
    expect(summarizeReport("nope")).toBeNull();
  });
});

describe("body cap", () => {
  const stream = (parts: string[]) =>
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const p of parts) c.enqueue(new TextEncoder().encode(p));
        c.close();
      },
    });

  test("stops reading past the cap, even across chunks", async () => {
    expect(await readCappedBody(stream(["a".repeat(10), "b".repeat(10)]), 16)).toBeNull();
    expect(await readCappedBody(stream(["abc", "def"]), 16)).toBe("abcdef");
    expect(await readCappedBody(null)).toBe("");
  });
});

describe("log limiter", () => {
  test("limits per client and overall, and resets each window", () => {
    const may = createLogLimiter({ windowMs: 1000, perClient: 2, total: 3, maxClients: 2 });
    expect(may("a", 0)).toBe(true);
    expect(may("a", 1)).toBe(true);
    expect(may("a", 2)).toBe(false);
    expect(may("b", 3)).toBe(true);
    expect(may("c", 4)).toBe(false); // total and client cap
    expect(may("a", 1000)).toBe(true); // new window
  });
});
