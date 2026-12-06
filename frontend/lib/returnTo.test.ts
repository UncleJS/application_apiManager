import { describe, expect, test } from "bun:test";
import { DEFAULT_RETURN_PATH, loginRedirectPath, safeReturnPath } from "./returnTo";

const ORIGIN = "https://admin.localhost:1100";
const check = (value: string | null | undefined) => safeReturnPath(value, ORIGIN);

describe("safeReturnPath", () => {
  test("keeps a same-origin path with a query string and hash", () => {
    expect(check("/apis?org=1")).toBe("/apis?org=1");
    expect(check("/users?tab=windows&id=2#row-2")).toBe("/users?tab=windows&id=2#row-2");
    expect(check("/sessions")).toBe("/sessions");
  });

  test("falls back for empty values", () => {
    expect(check(null)).toBe(DEFAULT_RETURN_PATH);
    expect(check(undefined)).toBe(DEFAULT_RETURN_PATH);
    expect(check("")).toBe(DEFAULT_RETURN_PATH);
  });

  test("rejects tab, newline and other control characters that browsers strip", () => {
    // ?returnTo=/%09/evil.example arrives here already decoded once.
    expect(check("/\t/evil.example")).toBe(DEFAULT_RETURN_PATH);
    expect(check("/\n/evil.example")).toBe(DEFAULT_RETURN_PATH);
    expect(check("/\r/evil.example")).toBe(DEFAULT_RETURN_PATH);
    expect(check("/\u0000/evil.example")).toBe(DEFAULT_RETURN_PATH);
    expect(check("/\u007f/evil.example")).toBe(DEFAULT_RETURN_PATH);
  });

  test("rejects protocol-relative and backslash targets", () => {
    expect(check("//evil.example")).toBe(DEFAULT_RETURN_PATH);
    expect(check("///evil.example")).toBe(DEFAULT_RETURN_PATH);
    expect(check("\\evil.example")).toBe(DEFAULT_RETURN_PATH);
    expect(check("/\\evil.example")).toBe(DEFAULT_RETURN_PATH);
    expect(check("/\\\\evil.example")).toBe(DEFAULT_RETURN_PATH);
    expect(check("\\\\evil.example")).toBe(DEFAULT_RETURN_PATH);
  });

  test("rejects absolute and scripting URLs", () => {
    expect(check("https://evil.example")).toBe(DEFAULT_RETURN_PATH);
    expect(check("http://evil.example/apis")).toBe(DEFAULT_RETURN_PATH);
    expect(check(`${ORIGIN}/apis`)).toBe(DEFAULT_RETURN_PATH);
    expect(check("javascript:alert(1)")).toBe(DEFAULT_RETURN_PATH);
    expect(check("JaVaScRiPt:alert(1)")).toBe(DEFAULT_RETURN_PATH);
    expect(check("data:text/html,hi")).toBe(DEFAULT_RETURN_PATH);
    expect(check("evil.example")).toBe(DEFAULT_RETURN_PATH);
  });

  test("rejects percent-encoded variants", () => {
    expect(check("/%09/evil.example")).toBe(DEFAULT_RETURN_PATH);
    expect(check("/%0a/evil.example")).toBe(DEFAULT_RETURN_PATH);
    expect(check("/%0D/evil.example")).toBe(DEFAULT_RETURN_PATH);
    expect(check("/%5Cevil.example")).toBe(DEFAULT_RETURN_PATH);
    expect(check("/%2F/evil.example")).toBe(DEFAULT_RETURN_PATH);
    expect(check("%2F%2Fevil.example")).toBe(DEFAULT_RETURN_PATH);
    expect(check("%2f%5cevil.example")).toBe(DEFAULT_RETURN_PATH);
    expect(check("/%E0%A4%A")).toBe(DEFAULT_RETURN_PATH); // malformed escape
  });

  test("works without an explicit origin (server render)", () => {
    expect(safeReturnPath("/apis?org=1")).toBe("/apis?org=1");
    expect(safeReturnPath("//evil.example")).toBe(DEFAULT_RETURN_PATH);
  });

  test("never returns to /login", () => {
    expect(check("/login")).toBe(DEFAULT_RETURN_PATH);
    expect(check("/login?returnTo=%2Fusers")).toBe(DEFAULT_RETURN_PATH);
    expect(check("/login/")).toBe(DEFAULT_RETURN_PATH);
    expect(check("/loginx")).toBe("/loginx");
  });
});

describe("loginRedirectPath", () => {
  const redirect = (path: string) => loginRedirectPath(path, ORIGIN);

  test("carries the current page as returnTo", () => {
    expect(redirect("/reports")).toBe("/login?returnTo=%2Freports");
    expect(redirect("/users?tab=2")).toBe("/login?returnTo=%2Fusers%3Ftab%3D2");
  });

  test("does not redirect when already on /login", () => {
    expect(redirect("/login")).toBeNull();
    expect(redirect("/login?returnTo=%2Freports")).toBeNull();
  });

  test("drops an unsafe current path instead of nesting it", () => {
    expect(redirect("//evil.example")).toBe("/login");
  });
});
