/**
 * Receives CSP and Trusted Types violation reports (report-uri and the
 * Reporting API's report-to). Logs a short line per report and keeps nothing:
 * only the directive and the origin of the blocked resource, never the page
 * path, query, sample or client details. Bodies are size-capped and logging is
 * rate-limited, so the endpoint cannot be used to flood the logs.
 */

const MAX_BODY_BYTES = 8 * 1024;
const MAX_LOGS_PER_MINUTE = 100;

let windowStart = 0;
let logged = 0;

const noContent = () => new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });

function blockedOrigin(value: unknown): string {
  if (typeof value !== "string" || !value) return "-";
  // Keywords such as "inline", "eval" or "trusted-types-sink" stay as they are.
  if (!value.includes(":")) return value.slice(0, 40);
  try {
    return new URL(value).origin;
  } catch {
    return value.split(":")[0].slice(0, 20);
  }
}

type Summary = { directive: string; blocked: string; disposition: string };

function summarize(entry: unknown): Summary | null {
  if (!entry || typeof entry !== "object") return null;
  const e = entry as Record<string, unknown>;
  // Reporting API: { type: "csp-violation", body: {...} }; report-uri: { "csp-report": {...} }.
  const body = (e.body ?? e["csp-report"]) as Record<string, unknown> | undefined;
  if (!body || typeof body !== "object") return null;
  const directive = body.effectiveDirective ?? body["effective-directive"] ?? body["violated-directive"];
  const blocked = body.blockedURL ?? body["blocked-uri"];
  return {
    directive: typeof directive === "string" ? directive.slice(0, 60) : "-",
    blocked: blockedOrigin(blocked),
    disposition: body.disposition === "report" ? "report-only" : "enforce",
  };
}

export async function POST(request: Request) {
  const length = Number(request.headers.get("content-length") ?? "0");
  if (length > MAX_BODY_BYTES) return noContent();

  let text: string;
  try {
    text = await request.text();
  } catch {
    return noContent();
  }
  if (text.length > MAX_BODY_BYTES) return noContent();

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return noContent();
  }

  const now = Date.now();
  if (now - windowStart > 60_000) {
    windowStart = now;
    logged = 0;
  }
  const entries = Array.isArray(parsed) ? parsed.slice(0, 10) : [parsed];
  for (const entry of entries) {
    const s = summarize(entry);
    if (!s || logged >= MAX_LOGS_PER_MINUTE) continue;
    logged++;
    console.warn(`csp-violation ${s.disposition} directive=${s.directive} blocked=${s.blocked}`);
  }
  return noContent();
}
