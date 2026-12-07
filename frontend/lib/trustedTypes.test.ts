// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { describe, expect, test } from "bun:test";
import { buildCsp, buildCspReportOnly } from "../proxy";
import { TRUSTED_TYPES_MODE, trustedTypesDirectives, trustedTypesPolicyScript, type TrustedTypesMode } from "./trustedTypes";

type Policy = { createHTML: (s: string) => unknown; createScript: (s: string) => unknown; createScriptURL: (s: string) => unknown };

/** Run the inline policy script against a stub trustedTypes and return the policy it created. */
function loadPolicy(mode: TrustedTypesMode, inlineText?: string, dev = false): { name?: string; policy?: Policy } {
  const created: { name?: string; policy?: Policy } = {};
  const trustedTypes = {
    createPolicy(name: string, policy: Policy) {
      created.name = name;
      created.policy = policy;
    },
  };
  const script = trustedTypesPolicyScript(mode, dev);
  const window = { trustedTypes };
  const location = { href: "https://admin.localhost:1100/users", origin: "https://admin.localhost:1100" };
  const document = { currentScript: { text: inlineText ?? script } };
  new Function("window", "trustedTypes", "location", "document", script)(window, trustedTypes, location, document);
  return created;
}

const REFUSED_URLS = [
  "https://evil.example/_next/static/a.js",
  "/api/a.js",
  "/_next/static/../../api/a.js",
  "/_next/static/%2e%2e/%2e%2e/api/a.js",
  "javascript:alert(1)",
  "data:text/javascript,1",
  "//evil.example/_next/static/a.js",
  "not a url :://",
];

describe("Trusted Types", () => {
  test("enforced by default, allowing only the default policy", () => {
    expect(TRUSTED_TYPES_MODE).toBe("enforce");
    expect(trustedTypesDirectives()).toEqual(["require-trusted-types-for 'script'", "trusted-types default"]);
  });

  for (const mode of ["enforce", "report-only"] as const) {
    test(`${mode}: the default policy passes same-origin /_next/static/ URLs and refuses (null, no throw) anything else`, () => {
      const { name, policy } = loadPolicy(mode);
      expect(name).toBe("default");
      expect(policy!.createScriptURL("/_next/static/chunks/a.js")).toBe("/_next/static/chunks/a.js");
      const abs = "https://admin.localhost:1100/_next/static/chunks/a.js";
      expect(policy!.createScriptURL(abs)).toBe(abs);
      for (const url of REFUSED_URLS) expect(policy!.createScriptURL(url)).toBeNull();
      expect(policy!.createHTML("<b>x</b>")).toBeNull();
      expect(policy!.createScript("alert(1)")).toBeNull();
    });
  }

  test("HTML: only an empty <script> and the exact inline script text pass", () => {
    const inline = `${trustedTypesPolicyScript("enforce")}\ntry{theme()}catch(e){}`;
    const { policy } = loadPolicy("enforce", inline);
    expect(policy!.createHTML("<script></script>")).toBe("<script></script>");
    expect(policy!.createHTML(inline)).toBe(inline);
    expect(policy!.createHTML(`${inline} `)).toBeNull();
    expect(policy!.createHTML("<script>alert(1)</script>")).toBeNull();
    expect(policy!.createHTML("<SCRIPT></SCRIPT>")).toBeNull();
    expect(policy!.createHTML("")).toBeNull();
    // The inline text never passes as script text.
    expect(policy!.createScript(inline)).toBeNull();
  });

  test("HTML: with no current script, only the empty <script> passes", () => {
    const { policy } = loadPolicy("enforce", "");
    expect(policy!.createHTML("<script></script>")).toBe("<script></script>");
    expect(policy!.createHTML("")).toBeNull();
  });

  test("the inline script cannot end its <script> element early", () => {
    for (const mode of ["enforce", "report-only"] as const) {
      expect(trustedTypesPolicyScript(mode)).not.toMatch(/<\/script|<!--/i);
    }
  });

  test("off: no policy script", () => {
    expect(trustedTypesPolicyScript("off")).toBe("");
  });
});

describe("dev relaxations (next dev only)", () => {
  test("production policy refuses script text; dev lets eval()-ed module code through", () => {
    expect(loadPolicy("enforce").policy!.createScript("1+1")).toBeNull();
    expect(loadPolicy("enforce", undefined, true).policy!.createScript("1+1")).toBe("1+1");
    // other sinks stay strict in dev
    expect(loadPolicy("enforce", undefined, true).policy!.createHTML("<img onerror=1>")).toBeNull();
  });

  test("production CSP has no eval or inline-style relaxations", () => {
    const prod = buildCsp("abc", "enforce", false);
    expect(prod).not.toMatch(/unsafe-/);
    const dev = buildCsp("abc", "enforce", true);
    expect(dev).toContain("'unsafe-eval'");
    expect(dev).toContain("style-src-elem 'self' 'unsafe-inline'");
  });
});

describe("proxy CSP", () => {
  test("style-src-attr is dev-only; the production policy has none", () => {
    expect(buildCsp("abc", "enforce", false)).not.toContain("style-src-attr");
    expect(buildCsp("abc")).not.toContain("style-src-attr");
    expect(buildCsp("abc", "enforce", true)).toContain("; style-src-attr 'unsafe-inline';");
  });

  test("enforce: Trusted Types in the enforced header, no report-only header", () => {
    const csp = buildCsp("abc");
    expect(csp).toContain("; require-trusted-types-for 'script'; trusted-types default;");
    expect(buildCspReportOnly()).toBeNull();
  });

  test("report-only and off: not enforced", () => {
    expect(buildCsp("abc", "report-only")).not.toContain("trusted-types");
    expect(buildCspReportOnly("report-only")).toBe(
      "require-trusted-types-for 'script'; trusted-types default; report-to csp; report-uri /csp-report"
    );
    expect(buildCsp("abc", "off")).not.toContain("trusted-types");
    expect(buildCspReportOnly("off")).toBeNull();
  });
});
