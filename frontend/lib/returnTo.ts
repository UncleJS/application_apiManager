/** Where to go after login when `returnTo` is missing or unsafe. */
export const DEFAULT_RETURN_PATH = "/apis";

// C0 controls, DEL and backslash. Browsers silently strip tab/CR/LF from URLs
// and treat "\" like "/", so "/\t/evil.example" or "/\\evil.example" would
// otherwise turn into the protocol-relative "//evil.example".
const UNSAFE_CHARS = /[\u0000-\u001f\u007f\\]/;

// Placeholder origin for server rendering, where there is no window.
const SSR_ORIGIN = "http://ssr.invalid";

function isUnsafePathText(text: string): boolean {
  return UNSAFE_CHARS.test(text) || !text.startsWith("/") || text.startsWith("//");
}

/**
 * Return a same-origin path (pathname + search + hash) that is safe to navigate
 * to after login, or DEFAULT_RETURN_PATH.
 *
 * The value must start with a single "/", contain no control characters or
 * backslashes (also after percent-decoding), and still resolve to the current
 * origin when parsed with `new URL(value, origin)`.
 */
export function safeReturnPath(value: string | null | undefined, origin?: string): string {
  if (typeof value !== "string" || value.length === 0) return DEFAULT_RETURN_PATH;

  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return DEFAULT_RETURN_PATH;
  }
  if (isUnsafePathText(value) || isUnsafePathText(decoded)) return DEFAULT_RETURN_PATH;

  const base = origin ?? (typeof window !== "undefined" ? window.location.origin : SSR_ORIGIN);
  let url: URL;
  try {
    url = new URL(value, base);
  } catch {
    return DEFAULT_RETURN_PATH;
  }
  if (url.origin !== new URL(base).origin) return DEFAULT_RETURN_PATH;
  if (!url.pathname.startsWith("/") || url.pathname.startsWith("//")) return DEFAULT_RETURN_PATH;

  return `${url.pathname}${url.search}${url.hash}`;
}
