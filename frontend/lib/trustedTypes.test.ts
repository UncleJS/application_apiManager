// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { describe, expect, test } from "bun:test";
import { buildCsp, buildCspReportOnly } from "../proxy";
import { TRUSTED_TYPES_MODE, trustedTypesDirectives, trustedTypesPolicyScript, type TrustedTypesMode } from "./trustedTypes";

type Policy = { createHTML: (s: string) => unknown; createScript: (s: string) => unknown; createScriptURL: (s: string) => unknown };

/** Run the inline policy script against a stub trustedTypes and return the policy it created. */
function loadPolicy(mode: TrustedTypesMode): { name?: string; policy?: Policy } {
  const created: { name?: string; policy?: Policy } = {};
  const trustedTypes = {
    createPolicy(name: string, policy: Policy) {
      created.name = name;
      created.policy = policy;
    },
  };
  const window = { trustedTypes };
  const location = { href: "https://admin.localhost:1100/users", origin: "https://admin.localhost:1100" };
  new Function("window", "trustedTypes", "location", trustedTypesPolicyScript(mode))(window, trustedTypes, location);
  return created;
}

describe("Trusted Types", () => {
  test("enforced by default, allowing only the default policy", () => {
    expect(TRUSTED_TYPES_MODE).toBe("enforce");
    expect(trustedTypesDirectives()).toEqual(["require-trusted-types-for 'script'", "trusted-types default"]);
  });

  test("enforce: the default policy passes same-origin /_next/static/ URLs and throws for anything else", () => {
    const { name, policy } = loadPolicy("enforce");
    expect(name).toBe("default");
    expect(policy!.createScriptURL("/_next/static/chunks/a.js")).toBe("/_next/static/chunks/a.js");
    const abs = "https://admin.localhost:1100/_next/static/chunks/a.js";
    expect(policy!.createScriptURL(abs)).toBe(abs);
    for (const url of [
      "https://evil.example/_next/static/a.js",
      "/api/a.js",
      "/_next/static/../../api/a.js",
      "/_next/static/%2e%2e/%2e%2e/api/a.js",
      "javascript:alert(1)",
      "data:text/javascript,1",
      "//evil.example/_next/static/a.js",
    ]) {
      expect(() => policy!.createScriptURL(url)).toThrow(TypeError);
    }
    expect(() => policy!.createHTML("<b>x</b>")).toThrow(TypeError);
    expect(() => policy!.createScript("alert(1)")).toThrow(TypeError);
  });

  test("report-only: the same checks return null instead of throwing", () => {
    const { policy } = loadPolicy("report-only");
    expect(policy!.createScriptURL("/_next/static/chunks/a.js")).toBe("/_next/static/chunks/a.js");
    expect(policy!.createScriptURL("/api/a.js")).toBeNull();
    expect(policy!.createHTML("<b>x</b>")).toBeNull();
    expect(policy!.createScript("1")).toBeNull();
  });

  test("off: no policy script", () => {
    expect(trustedTypesPolicyScript("off")).toBe("");
  });
});

describe("proxy CSP", () => {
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
