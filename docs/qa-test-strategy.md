# QA & Test Strategy — apiManager

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](../LICENSE)
[![Bun](https://img.shields.io/badge/Bun-runtime-000000?logo=bun&logoColor=white)](../backend/package.json)
[![Elysia](https://img.shields.io/badge/Elysia-backend-f472b6)](../backend/package.json)
[![Tests: bun test](https://img.shields.io/badge/tests-bun_test-f59e0b)](../backend/package.json)

> Updated: 2026-04-05 | Refresh when tests, auth, or proxy behavior changes.

## Table of Contents

- [0. Baseline: Current Test Coverage](#0-baseline-current-test-coverage)
- [1. High-Risk Workflows (priority-ordered)](#1-high-risk-workflows-priority-ordered)
  - [P0 — Proxy Authorization Engine (`src/proxy.ts`, `src/access.ts`)](#p0--proxy-authorization-engine-srcproxyts-srcaccessts)
  - [P0 — Session Lifecycle (`src/sessions.ts`, `src/middleware/authenticate.ts`)](#p0--session-lifecycle-srcsessionsts-srcmiddlewareauthenticatets)
  - [P1 — RBAC / Org Isolation (`src/routes/users.ts`, `src/routes/apis.ts`, `src/routes/permissions.ts`)](#p1--rbac--org-isolation-srcroutesusersts-srcroutesapists-srcroutespermissionsts)
  - [P1 — Access Window Validation (`src/routes/windows.ts`, `src/utils/time.ts`)](#p1--access-window-validation-srcrouteswindowsts-srcutilstimets)
  - [P1 — Reports (`src/routes/reports.ts`)](#p1--reports-srcroutesreportsts)
  - [P2 — Audit & Access Logging (`src/logging.ts`)](#p2--audit--access-logging-srcloggingts)
  - [P2 — Timestamp / Timezone Correctness](#p2--timestamp--timezone-correctness)
- [2. Test Plan](#2-test-plan)
  - [Layer 1 — Unit Tests (no DB, pure logic)](#layer-1--unit-tests-no-db-pure-logic)
  - [Layer 2 — Integration Tests (live DB in container)](#layer-2--integration-tests-live-db-in-container)
  - [Layer 3 — Proxy Authorization Matrix](#layer-3--proxy-authorization-matrix)
  - [Layer 4 — E2E (Playwright, optional / Phase 2)](#layer-4--e2e-playwright-optional--phase-2)
- [3. Definition of Done](#3-definition-of-done)
- [4. Release Checklist](#4-release-checklist)
- [5. Tooling Decision](#5-tooling-decision)
- [6. Observability / Verification Gaps](#6-observability--verification-gaps)
- [7. Known Bugs Found During Review](#7-known-bugs-found-during-review)

---

## 0. Baseline: Current Test Coverage

Automated backend tests now exist and run with `bun test`.

Current committed coverage includes:
- `src/proxy.test.ts`
- `src/utils/datetime.test.ts`
- `src/utils/audit.test.ts`
- `src/utils/network.test.ts`

The biggest remaining QA risk is still limited coverage around auth flows, RBAC/org isolation, reports, and the proxy authorization matrix.

[↑ Back to TOC](#table-of-contents)

---

## 1. High-Risk Workflows (priority-ordered)

### P0 — Proxy Authorization Engine (`src/proxy.ts`, `src/access.ts`)
The most critical code path. Incorrectly granting proxy access = security breach.

| Risk | Source |
|---|---|
| `isWithinWindows` midnight-crossing logic (startMinutes > endMinutes branch) | `access.ts:55-65` |
| No windows configured → returns `false` (deny) — intentional, but surprising | `access.ts:38-40` |
| `getMatchingApi` SQL `LIKE CONCAT(base_path, '/%')` — shortest path wins if ORDER BY LENGTH DESC fails | `access.ts:72-80` |
| `global_admin` bypasses window and permission checks entirely | `proxy.ts:89` |
| `org_admin` role is NOT a proxy bypass — relies on `isAssigned` | `proxy.ts:91-106` |
| HTML `Accept` header triggers 302 redirect instead of 401 JSON | `proxy.ts:127-132` |
| Upstream `fetch` errors return 502 but still log access — log integrity depends on DB | `proxy.ts:189-202` |
| `x-forwarded-for` header is trusted as-is for client IP — spoofable | `proxy.ts:20-24` |

[↑ Back to TOC](#table-of-contents)

### P0 — Session Lifecycle (`src/sessions.ts`, `src/middleware/authenticate.ts`)

| Risk | Source |
|---|---|
| `isSessionExpired`: `revoked_UTC` stored in DB as raw string; comparison done by Luxon `fromSQL` — timezone assumption baked in | `sessions.ts:67-75` |
| `touchSession` called BEFORE expiry check in `authenticate.ts` — no, actually after — verify order carefully | `authenticate.ts:52-57` |
| Token is SHA-256 hash of 256-bit random — strong, but never rotated after use | `sessions.ts:14-17` |
| Cookie is `SameSite=Strict; Secure` — HTTPS is still required for browser cookie flows | `authenticate.ts:55-62` |
| Logout revokes the backing session token and clears the cookie; verify both bearer and cookie logout paths in integration tests | `routes/auth.ts:78-99` |

[↑ Back to TOC](#table-of-contents)

### P1 — RBAC / Org Isolation (`src/routes/users.ts`, `src/routes/apis.ts`, `src/routes/permissions.ts`)

| Risk | Source |
|---|---|
| `org_admin` creating users: `targetOrganizationId` falls back to `authUser.organizationId` but body `organizationId` check only fires if `body.organizationId !== authUser.organizationId` — off-by-one trust | `users.ts:48-52` |
| `permissions/unassign` has NO org check — any authenticated user can unassign any permission | `permissions.ts:40-52` |
| `apis.put /:id` org_admin check only guards `body.organizationId`; no check that the target API belongs to their org | `apis.ts:67-70` |
| `users.put /:id` body `organizationId` guard checks `!== undefined` but the actual SQL only runs `if (body.organizationId)` — falsy 0 skipped | `users.ts:92,104` |

[↑ Back to TOC](#table-of-contents)

### P1 — Access Window Validation (`src/routes/windows.ts`, `src/utils/time.ts`)

| Risk | Source |
|---|---|
| `window.post` inserts but uses `ORDER BY id DESC LIMIT 1` to retrieve created ID — race condition with concurrent inserts | `windows.ts:43-47` |
| No validation that `startTime < endTime` when creating/updating (only format validated) | `windows.ts:8-16` |
| No authorization check: any org user can create windows for ANY `subjectId` (user/api outside their org) | `windows.ts:POST` |
| `parseTimeToMinutes` rounds seconds ≥30 up — not documented, subtle | `access.ts:33-36` |

[↑ Back to TOC](#table-of-contents)

### P1 — Reports (`src/routes/reports.ts`)

| Risk | Source |
|---|---|
| `resolveRange`: `toRaw && !fromRaw` sets `start = end.startOf("day")` but uses REPORT_TZ — could return wrong day at midnight boundary | `reports.ts:50-53` |
| `start > end` checked AFTER partial assignment — if only `to` is given, `start` is recalculated then checked | `reports.ts:55-58` |
| `normalizeRow` casts BigInt (`COUNT(*)`) with `Number()` — safe up to 2^53, but silently wrong beyond | `reports.ts:64-80` |
| Raw SQL in `ORG_QUERY`/`USER_QUERY` uses `sql.raw()` with array params (not template) — verify mysql2 binding order | `reports.ts:89-120` |

[↑ Back to TOC](#table-of-contents)

### P2 — Audit & Access Logging (`src/logging.ts`)

| Risk | Source |
|---|---|
| `getDenyReasonId` / `getAuditActionId` / `getAuditEntityId` throw hard errors if the lookup row is missing — unhandled audit failure crashes the response | `logging.ts:40-57` |
| Access log INSERT is fire-and-forget within route handlers — if DB is down, the request fails mid-flight with no user-facing message | `logging.ts:3-22` |
| `logAudit` called AFTER the data mutation succeeds — audit gap on concurrent failures | multiple routes |

[↑ Back to TOC](#table-of-contents)

### P2 — Timestamp / Timezone Correctness

| Risk | Source |
|---|---|
| DB stores UTC in `*_UTC` columns; report `from`/`to` are UTC days (`yyyy-MM-dd`) or instants with `Z`/offset, and zone-less date-times are refused (`parseReportBound`, covered by `reports.test.ts`) | `reports.ts:parseReportBound` |
| Window evaluation uses wall-clock time in `ACCESS_WINDOW_TZ` (`windowClock()`, validated at startup, DST covered by `access.test.ts`) — a wrong zone setting would shift every window | `access.ts:windowClock` |
| `isSessionExpired` compares `DateTime.utc()` vs `fromSQL(last_activity_UTC, {zone: "utc"})` — assumes DB string is UTC. Any manual DB edit in local time would grant extra idle time | `sessions.ts:67-75` |

[↑ Back to TOC](#table-of-contents)

---

## 2. Test Plan

### Layer 1 — Unit Tests (no DB, pure logic)

**Target:** `src/utils/time.ts`, `src/utils/datetime.ts`, `src/sessions.ts` (expiry function), `src/access.ts` (window math), `src/routes/reports.ts` (range helpers)

| Test ID | File | What to test |
|---|---|---|
| U-01 | `time.ts` | `isValidTime`: valid, invalid hour/minute/second, missing parts |
| U-02 | `time.ts` | `isFiveMinuteIncrement`: 0, 5, 10, 59, 61, NaN |
| U-03 | `datetime.ts` | `nowUtc` returns `yyyy-LL-dd HH:mm:ss` format |
| U-04 | `datetime.ts` | `toUtcSql` converts SAST DateTime to UTC SQL string correctly |
| U-05 | `sessions.ts` | `isSessionExpired`: not expired, idle-expired, hard-expired, revoked |
| U-06 | `sessions.ts` | `generateSessionToken` returns 32-byte base64url string |
| U-07 | `access.ts` | `parseTimeToMinutes` (extracted): rounding at second=30 |
| U-08 | `access.ts` | `isWithinWindows` with mocked DB: window matches, no match, midnight-crossing, inactive window, no windows (returns false) |
| U-09 | `reports.ts` | `parseDate`: valid ISO date, valid datetime, invalid string, boundary=start vs end |
| U-10 | `reports.ts` | `resolveRange`: from+to, from only, to only, from>to error, no params (fallback used) |
| U-11 | `reports.ts` | `withTotals` aggregation: empty array, one row, multiple rows, BigInt coercion |
| U-12 | `middleware/authenticate.ts` | `normalizeRole`: null, undefined, `" Org Admin "`, `"org-admin"` |

[↑ Back to TOC](#table-of-contents)

### Layer 2 — Integration Tests (live DB in container)

**Target:** route handlers via Elysia `app.handle()` with a test MariaDB seeded from `seed.ts`

| Test ID | Route | Scenario |
|---|---|---|
| I-01 | `POST /auth/login` | valid credentials → 200 + cookie set |
| I-02 | `POST /auth/login` | wrong password → 401 |
| I-03 | `POST /auth/login` | archived user → 403 |
| I-04 | `GET /auth/me` | valid session → user object |
| I-05 | `GET /auth/me` | no cookie → 401 |
| I-06 | `POST /auth/logout` | valid session → revoked, cookie cleared |
| I-07 | `GET /apis` | global_admin sees all orgs; org_admin sees own; user sees assigned+public |
| I-08 | `POST /apis` | org_admin tries to create API in other org → 403 |
| I-09 | `PUT /apis/:id` | org_admin tries to move API to other org → 403 |
| I-10 | `POST /permissions/assign` | user and API in different orgs → 403 |
| I-11 | `POST /permissions/unassign` | user in different org → should be 403 (currently **no check** — this is a bug test) |
| I-12 | `POST /users` | org_admin creates global_admin role → 403 |
| I-13 | `POST /users/:id/archive` | org_admin archives user in other org → 403 |
| I-14 | `POST /windows` | user creates window for API in other org → should be 403 (currently **no check**) |
| I-15 | `GET /reports/orgs/weekly` | valid range → correct totals; `from > to` → 400 |
| I-16 | `GET /reports/users/weekly` | org_admin sees own org only; global_admin sees all |

[↑ Back to TOC](#table-of-contents)

### Layer 3 — Proxy Authorization Matrix

These are critical enough to warrant a dedicated test suite against `handleProxy` with mocked DB responses.

| Test ID | Scenario | Expected |
|---|---|---|
| P-01 | Disabled API (`is_enabled=0`) | 403 API_DISABLED |
| P-02 | Public API, no auth | 200 (proxied) |
| P-03 | Public API, outside window | 403 API_OUTSIDE_ALLOWED_HOURS |
| P-04 | Private API, no auth, HTML Accept | 302 to /login |
| P-05 | Private API, no auth, JSON Accept | 401 AUTH_REQUIRED |
| P-06 | Private API, expired idle session | 401 SESSION_EXPIRED, cookie cleared |
| P-07 | Private API, hard-expired session | 401 SESSION_EXPIRED |
| P-08 | Private API, valid session, user not assigned | 403 USER_NOT_ASSIGNED_TO_API |
| P-09 | Private API, valid session, user in different org | 403 USER_ORG_MISMATCH |
| P-10 | Private API, user outside user window | 403 USER_OUTSIDE_ALLOWED_HOURS |
| P-11 | global_admin, all checks bypassed | 200 (proxied) |
| P-12 | `always_on=1` API, outside window | 200 (window skipped) |
| P-13 | API path not found | 404 API_NOT_FOUND |
| P-14 | Upstream 502 | 502 + access log recorded |
| P-15 | Window: midnight-crossing (e.g. 23:00–01:00), in range | 200 |
| P-16 | Window: midnight-crossing, out of range | 403 |

[↑ Back to TOC](#table-of-contents)

### Layer 4 — E2E (Playwright, optional / Phase 2)

Low priority until integration suite is green. Smoke tests only:
- Login → dashboard redirect
- Create API → appears in list
- Archive user → user is inactive
- Report page loads with data

Implemented so far:
- `e2e/password-change.spec.mjs`: first-login forced change, wrong current password, voluntary change, session revoke after five wrong current passwords, login 429 message, theme toggle, axe WCAG 2.2 AA, no CSP violations.
- `e2e/security-pages.spec.mjs` (runs after it, signed in with the new password): the enforced CSP on `/login`, `/users` and the 404 page contains `require-trusted-types-for 'script'` and `trusted-types default`; the default policy passes only `/_next/static/` script URLs; then a tour of every admin page (organisations, users with the add/edit dialogs and the permissions and windows editors, APIs, reports with the date calendar and tabs, sessions), the theme toggle, the 404 page and the global error page, whose "Try again" must bring the app back (it remounts the root layout and its inline script on the client), with zero CSP or Trusted Types violations and zero uncaught page errors.

Run it with `JOB=<slug> PORT_OFFSET=<n> e2e/run.sh` against a fresh install; Playwright runs in a throwaway container in the pod. Notes:
- The new admin password comes from `E2E_ADMIN_NEW_PASSWORD` (12 characters to 64 bytes, so the derived `<password>-<n>` stays under the 72-byte limit). If it is unset, `run.sh` generates one and saves it to `e2e/.last-admin-password` (mode 600, gitignored), printing only the path, so the admin is recoverable after the run. An existing file is never replaced: the run stops and asks for `E2E_ADMIN_NEW_PASSWORD="$(cat e2e/.last-admin-password)"`. `uninstall.sh --purge` deletes the file with the database.
- Violations are checked twice: in the browser (the `securitypolicyviolation` event, the console, and every uncaught page error, enforced and report-only) and, after the run, in the frontend log (`csp-violation` lines from `/csp-report`; the run also fails if `podman logs` fails). Either finding fails the run. The default policy returns `null` for what it refuses and never throws: a throwing policy would produce neither a violation event nor a report, and both checks would be blind. Chromium's Reporting API uploads (`report-to`) never complete in the container against Caddy's untrusted internal CA, so for page navigations the suite drops the `report-to` directive and the `Reporting-Endpoints` header (nothing else) and Chromium sends reports to the same endpoint through `report-uri` at once. A deliberate `innerHTML` assignment under the enforced policy was used once to confirm that the listener, the uncaught `TypeError` and the frontend log all catch it.

[↑ Back to TOC](#table-of-contents)

---

## 3. Definition of Done

A release is ready when:

- [ ] All unit tests pass in the dev container (`podman exec api-manager-dev sh -lc 'cd /workspace/backend && bun test'`, and the same for `frontend/`)
- [ ] All integration tests pass against a fresh seeded DB
- [ ] All proxy authorization matrix cases pass
- [ ] `bun run lint` passes with zero warnings in both `backend/` and `frontend/` (in the dev container, never on the host)
- [ ] `bun run build` (frontend, in the dev container) succeeds with zero TypeScript errors
- [ ] No `any` types introduced at route boundaries without justification
- [ ] All new endpoints covered by at least one happy-path integration test
- [ ] UTC timestamps verified for any new time-related code
- [ ] `AGENTS.md` updated if new test commands are added

[↑ Back to TOC](#table-of-contents)

---

## 4. Release Checklist

```
[ ] Run: scripts/dev.sh (rebuilds the dev container with the current source)
[ ] Run: podman exec api-manager-dev sh -lc 'cd /workspace/backend && bun run lint'
[ ] Run: podman exec api-manager-dev sh -lc 'cd /workspace/frontend && bun run lint --max-warnings=0'
[ ] Run: podman exec api-manager-dev sh -lc 'cd /workspace/backend && bun test' (and /workspace/frontend)
[ ] Verify seed.ts still runs clean on fresh schema
[ ] Verify DB migration applies cleanly (drizzle-kit migrate)
[ ] Check /openapi.json for any undocumented new fields
[ ] Confirm all timestamps in DB are UTC (spot-check access_logs)
[ ] Confirm frontend date inputs take and show yyyy-MM-dd, and times show as yyyy-MM-dd HH:mm:ss local time (no M/d/yyyy, no AM/PM)
[ ] Smoke-test login → me → logout via /docs Swagger UI
[ ] Confirm archived user cannot proxy-authenticate
[ ] Confirm uninstall.sh --purge does not affect running services
```

[↑ Back to TOC](#table-of-contents)

---

## 5. Tooling Decision

**Question:** What test runner to use for the backend (Bun + Elysia + TypeScript)?

| Option | Pros | Cons | Recommended? |
|---|---|---|---|
| **Bun built-in (`bun:test`)** | Zero config, native TypeScript, fastest, already in AGENTS.md as preferred runtime | Smaller ecosystem, fewer mocking utilities | ✅ **Recommended first** |
| Vitest | Rich mocking (vi.mock), watch mode, compatible with bun via `--reporter` | Adds a dependency, slightly slower startup | Good second choice |
| Jest | Mature, widely known | Requires ts-jest or babel, slow, heavy | Not recommended |
| Playwright (E2E only) | First-class E2E, headless/headed, trace viewer | Overkill for unit/integration; needs running containers | Phase 2 only |

**Recommendation:** Start with `bun:test` (no extra deps) + a single `vitest.config.ts` (or `bunfig.toml`) if mocking complexity grows. Add `@testing-library/react` for frontend component tests in a future sprint.

**Config to add to `backend/package.json`:**
```json
"scripts": {
  "test": "bun test",
  "test:watch": "bun test --watch",
  "test:coverage": "bun test --coverage"
}
```

[↑ Back to TOC](#table-of-contents)

---

## 6. Observability / Verification Gaps

| Gap | Impact | Fix |
|---|---|---|
| No structured logging to stdout — only DB audit logs | Ops cannot tail failures in real-time | Add `console.info` for proxy deny decisions with reason code |
| `getDenyReasonId` throws if unknown code — silently crashes log INSERT | Access log is lost, request may return 500 | Add `INSERT IGNORE` or pre-load deny reason IDs at startup |
| No health check endpoint documents DB connectivity | Quadlet health check is TCP only | Add `GET /health` that pings DB |
| Session `touchSession` is fire-and-forget — DB write failure is silent | Session appears active but activity not tracked | Await and log errors |
| No request ID / correlation ID in proxy or admin API | Cannot correlate access log with upstream trace | Add `X-Request-Id` header on ingress |
| Report BigInt overflow | Silent wrong totals above 9PB | Validate or use BigInt throughout |

[↑ Back to TOC](#table-of-contents)

---

## 7. Known Bugs Found During Review

| ID | Severity | Location | Description |
|---|---|---|---|
| BUG-01 | High | `permissions.ts:40` | `/permissions/unassign` has no org isolation — any authenticated user can unassign |
| BUG-02 | High | `routes/windows.ts:POST` | No org/ownership check on window creation — any user can create windows for any subject |
| BUG-03 | Medium | `routes/apis.ts:PUT/:id` | org_admin PATCH does not verify the target API belongs to their org before updating |
| BUG-04 | Medium | `routes/users.ts:104` | `if (body.organizationId)` — falsy 0 silently skipped; should be `!== undefined` |
| BUG-05 | Low | `proxy.ts:logout` | Bearer-token logout does not revoke the token in DB, only clears cookie |
| BUG-06 | Low | `windows.ts:43` | Race condition retrieving last inserted window ID via `ORDER BY id DESC` |
| BUG-07 | Low | `access.ts:33` | `parseTimeToMinutes` second-rounding not documented; inconsistent with DB `time` type precision |

[↑ Back to TOC](#table-of-contents)

---

© 2026 UncleJS — Licensed under [AGPL-3.0-or-later](https://www.gnu.org/licenses/agpl-3.0.txt)
