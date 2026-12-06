# Operations Guide

[![License: CC BY-NC-SA 4.0](https://img.shields.io/badge/License-CC_BY--NC--SA_4.0-lightgrey.svg)](../LICENSE.md)
[![Bun](https://img.shields.io/badge/Bun-runtime-000000?logo=bun&logoColor=white)](../backend/package.json)
[![Next.js](https://img.shields.io/badge/Next.js-14-000000?logo=nextdotjs&logoColor=white)](../frontend/package.json)
[![Podman Quadlet](https://img.shields.io/badge/Podman-Quadlet-892CA0?logo=podman&logoColor=white)](../quadlet/)

## Table of Contents

- [Quickstart (Podman Quadlet)](#quickstart-podman-quadlet)
- [Sessions](#sessions)
- [Health checks](#health-checks)
- [Seed data (dev/test)](#seed-data-devtest)
- [Default admin (dev/test)](#default-admin-devtest)
- [phpMyAdmin login](#phpmyadmin-login)
- [Rebuild / remove](#rebuild--remove)
  - [install.sh vs rebuild.sh](#installsh-vs-rebuildsh)
  - [Rebuild and remove commands](#rebuild-and-remove-commands)
- [Environment variables](#environment-variables)
- [Ports](#ports)
- [Reverse proxy usage](#reverse-proxy-usage)
- [Base path ownership](#base-path-ownership)
- [Reports date range](#reports-date-range)
- [Access windows schema note](#access-windows-schema-note)
- [TLS](#tls)

## Quickstart (Podman Quadlet)
1. Copy `.env.example` to `.env`.
2. Run `scripts/install.sh`.
3. After code changes, use `scripts/rebuild.sh`.
4. Open the UI:
   - Admin UI and admin API (`/api`): `https://admin.localhost:1100`
   - Gateway (proxied APIs only): `https://gw.localhost:1101`
   - phpMyAdmin (only when enabled): `https://localhost:1102`

Notes:
- The helper scripts need only bash, `podman` and `systemctl --user` on the host; `.env` normalisation is plain bash.
- `scripts/install.sh` installs only the runtime Quadlets; build/start the separate dev container with `scripts/dev.sh`.
- Public endpoints are served over HTTPS with a Caddy internal certificate; your browser will show a warning.
- The UI calls the admin API on the same origin, `https://admin.localhost:1100/api/*`. The gateway host serves no admin routes and never sees the session cookie.
- Plain `https://localhost:1100` and `https://localhost:1101` redirect to the admin and gateway hosts. For `curl`, use `--resolve admin.localhost:1100:127.0.0.1` (and the same for `gw.localhost:1101`).
- `https://admin.localhost:1100/api/healthz` is liveness. `https://admin.localhost:1100/api/readyz` is readiness (database up). Swagger at `/api/docs` is served only when `DOCS_ENABLED=true`.
- Published ports listen on `127.0.0.1` only. MariaDB has no host port; it is only reachable inside the pod.

[↑ Back to TOC](#table-of-contents)

## Sessions
- Browser sessions use the cookie `__Host-api_manager_session` (`Secure`, `HttpOnly`, `SameSite=Strict`, `Path=/`, no `Domain`). It is valid on the admin host only.
- On the admin API, clients can send the session token as the cookie or as `Authorization: Bearer <token>`. On the gateway host, only `Authorization: Bearer <token>` is accepted.
- Idle timeout: 60 minutes. Hard max: 180 minutes.

API client usage:
- `POST https://admin.localhost:1100/api/auth/login` with JSON `{ "username": "...", "password": "..." }`, plus `Content-Type: application/json` and an `X-Requested-With` header (any value).
- Response sets the auth cookie and returns `{ "ok": true }`
- The login JSON body does **not** include the session token.
- Non-browser clients that want bearer auth must extract the `__Host-api_manager_session` value from the `Set-Cookie` header, then send it as `Authorization: Bearer <token>`.

CSRF rules on the admin API (checked before authentication):
- `Sec-Fetch-Site`, when sent, must be `same-origin` or `none` (otherwise 403 `CROSS_SITE_REQUEST`).
- `Origin`, when sent, must equal `CORS_ORIGIN` (otherwise 403 `ORIGIN_MISMATCH`).
- `POST`, `PUT`, `PATCH` and `DELETE` need an `X-Requested-With` header (otherwise 403 `CSRF_HEADER_REQUIRED`).
- A request body must be `application/json` (otherwise 415 `UNSUPPORTED_MEDIA_TYPE`).
- Responses carry `Vary: Origin, Sec-Fetch-Site`.

[↑ Back to TOC](#table-of-contents)

## Health checks
Container healthchecks are configured in Quadlet container units for:
- MariaDB (ping)
- Backend (HTTP `/readyz` inside the pod)
- Frontend (HTTP root)
- Edge (Caddy process check)

[↑ Back to TOC](#table-of-contents)

## Seed data (dev/test)
`scripts/install.sh` reads seed flags from the root `.env` file.

Enable dev/test seed data during install:
- Set `SEED_DATA=true` in `.env`, then run `scripts/install.sh`.
- Install runs seed once with `ALLOW_SEED=true`. The long-running production backend ignores `SEED_DATA` and `SEED_ACCESS_LOGS` unless that one-shot flag is set, so a leftover seed flag does not crash the API.
- Seeded users: `global-admin`, `acme-admin`, `acme-user`, `globex-admin`, `globex-user`.
- All seeded users share the same password from `SEED_USER_PASSWORD`.
- If `SEED_USER_PASSWORD` is blank or still `change_this_for_seeded_users`, `scripts/install.sh` auto-generates a non-placeholder value in `.env`.
- Manual seed refuses `NODE_ENV=production` unless `ALLOW_SEED=true`, and refuses known default passwords. `scripts/seed.sh` sets `ALLOW_SEED=true` for that one-shot run. Set `SEED_USER_PASSWORD` to a unique value. There is no built-in default password.

Enable access log seed generation (250k rows for 2025-01-01 to 2026-02-03):
- Set `SEED_DATA=true` and `SEED_ACCESS_LOGS=true` in `.env`, then run `scripts/install.sh`.
- This can take a few minutes; progress logs print every 10k rows.
- If access logs already exist, setup skips access log seeding.

[↑ Back to TOC](#table-of-contents)

## Default admin (dev/test)
- Username: `global-admin`
- Without `SEED_DATA`, the bootstrap admin password comes from `BOOTSTRAP_ADMIN_PASSWORD` and must not be left at a placeholder value.
- With `SEED_DATA=true`, `global-admin` is also part of the seeded user set and uses the shared seeded-user password described above.
- Changing `BOOTSTRAP_ADMIN_PASSWORD` does not rotate an existing `global-admin` password. Change it through the users API, which revokes that user's sessions.

[↑ Back to TOC](#table-of-contents)

## phpMyAdmin login
- Off by default. Enable with `ENABLE_PHPMYADMIN=true` in `.env` or `scripts/install.sh --enable-phpmyadmin`. The CLI flag is written back into `.env` so a later install keeps phpMyAdmin.
- URL when enabled: `https://localhost:1102`
- Login is required (no auto-login).
- Use the MariaDB credentials from `.env` (`MARIADB_USER` / `MARIADB_PASSWORD`).

[↑ Back to TOC](#table-of-contents)

## Rebuild / remove
### install.sh vs rebuild.sh
- `scripts/install.sh` installs runtime Quadlet units, normalizes the repo-local `.env` in place, builds images, starts services, waits for DB, runs migrations, and optionally seeds.
- `scripts/dev.sh` installs/rebuilds only the dev Quadlet and restarts the dev container.
- `scripts/rebuild.sh` rebuilds backend and/or frontend images and restarts those services.
- Use `scripts/rebuild.sh` when you need code changes to take effect immediately.
- Neither script removes volumes or deletes data.

[↑ Back to TOC](#table-of-contents)

### Rebuild and remove commands
- Rebuild containers: `scripts/rebuild.sh`
- Stop services: `scripts/stop.sh`
- Remove services, containers, pod, repo-built images and unused base images (keeps volumes and Quadlet units): `scripts/uninstall.sh`
- Also delete volumes: `scripts/uninstall.sh --purge` (asks you to type `YES` unless `JOB` is set)
- Also remove the Quadlet units: `scripts/uninstall.sh --remove-quadlets`
- Leave nothing behind: `scripts/uninstall.sh --purge --remove-quadlets`. Every run ends with a leftover check and exits non-zero if anything that should be gone remains.
- Parallel job install: `JOB=<slug> PORT_OFFSET=<n> scripts/uninstall.sh` targets only that job's install.
- Without `JOB`, `--purge` first asks you to type `YES`; any other answer aborts before anything is removed. Purge deletes the named volumes `api-manager-db`, `api-manager-tls`, `api-manager-jwt`, `api-manager-caddy-config`, `api-manager-caddy-data`, and `api-manager-dev`, including the `systemd-` prefixed copies when they exist.

[↑ Back to TOC](#table-of-contents)

## Environment variables
Create a `.env` file at repo root (see `.env.example`).
Scripts load `.env` automatically, even when run from `scripts/`.

Backend:
- `PORT` (internal backend port; Quadlet sets the pod-internal backend port)
- `DB_HOST` (default `127.0.0.1`)
- `DB_PORT` (default: the standard MariaDB port, pod-internal only)
- `DB_USER` (default `api_manager`)
- `DB_PASSWORD` (default `api_manager_password`)
- `DB_DATABASE` (default `api_manager`)
- `BOOTSTRAP_ADMIN` (default `true`)
- `BOOTSTRAP_ADMIN_PASSWORD` (must be non-default when bootstrap admin is enabled)
- `SEED_DATA` (default `false`)
- `SEED_ACCESS_LOGS` (default `false`)
- `CORS_ORIGIN` (default `https://admin.localhost:1100`): the admin origin, used by CORS, the CSRF `Origin` check and the gateway's login redirect
- `PORT` (default `3001`): admin API listener; `GATEWAY_PORT` (default `3002`): gateway listener. Both are pod-internal.
- `DB_WAIT_RETRIES` (default `60`)
- `DB_WAIT_DELAY_MS` (default `2000`)
- `SESSION_IDLE_SECONDS` (default `3600`)
- `SESSION_HARD_MAX_SECONDS` (default `10800`)
- `PROXY_MAX_REQUEST_BYTES`, `PROXY_MAX_RESPONSE_BYTES`

Setup script:
- `MARIADB_ROOT_PASSWORD` (required; used by MariaDB and by `scripts/install.sh` readiness checks)
- `DB_ROOT_PASSWORD` (compatibility alias present in `.env.example`)
- `DB_HOST` (default `127.0.0.1`)

Frontend:
- None. The UI always calls same-origin `/api`; `NEXT_PUBLIC_API_URL` is no longer read and can be removed from older `.env` files.

[↑ Back to TOC](#table-of-contents)

## Ports
Registered range `1100-1109`; the numbers live in `scripts/common.sh`.
All published ports listen on `127.0.0.1` only.
- Admin host (UI + `/api`): `1100`
- Gateway host (proxied APIs): `1101`
- phpMyAdmin: `1102` (only when enabled)
- Pod-internal only: frontend 3000, admin API 3001, gateway 3002, MariaDB 3306

[↑ Back to TOC](#table-of-contents)

## Reverse proxy usage
Requests to the gateway host `https://gw.localhost:1101` are routed by longest-prefix match on `base_path`.
The suffix after `base_path` is appended to `target_url`.
Each configured `base_path` must be globally unique across all organisations.

Gateway authentication is bearer-only: send `Authorization: Bearer <session token>`. The gateway never reads cookies, and Caddy strips any `Cookie` header on that host.

Proxied responses are treated as untrusted:
- Forced: `Content-Security-Policy: sandbox; default-src 'none'; frame-ancestors 'none'`, `X-Content-Type-Options: nosniff`, `Cross-Origin-Resource-Policy: same-origin`.
- Dropped from upstream: `Set-Cookie`, `Content-Security-Policy*`, `Access-Control-*`, `Cross-Origin-*`, `Service-Worker-Allowed`, `Clear-Site-Data`, `Refresh`, `Link`, `NEL`, `Report-To`, `Reporting-Endpoints`, `Alt-Svc`, `Accept-CH`, `Critical-CH`, `Strict-Transport-Security` and hop-by-hop headers.
- The forced headers are on every gateway response, including errors; Caddy also sets the CSP and CORP on the gateway host.

Browser login flow:
- If a restricted API is opened in a browser without a token, the user is redirected to the admin host's `/login` (`https://admin.localhost:1100/login`).
- Browsers do not send a bearer token by themselves, so restricted APIs are meant for API clients; public APIs work in a browser.

API client login flow:
- `POST https://admin.localhost:1100/api/auth/login` returns `{ ok: true }` and sets the auth cookie.
- Take the token from `Set-Cookie` and send it to the gateway as `Authorization: Bearer <token>`.

Example 1 (simple passthrough):
- `base_path`: `/acme/orders`
- `target_url`: `https://example.com/acme/orders`
- Request: `https://gw.localhost:1101/acme/orders/123?status=open`
- Upstream: `https://example.com/acme/orders/123?status=open`

Example 2 (different upstream root):
- `base_path`: `/globex/billing`
- `target_url`: `https://api.globex.com/v2`
- Request: `https://gw.localhost:1101/globex/billing/invoices/55`
- Upstream: `https://api.globex.com/v2/invoices/55`

Example 3 (public API, no auth):
```bash
curl -k --resolve gw.localhost:1101:127.0.0.1 https://gw.localhost:1101/global/public/ping
```

Example 4 (restricted API):
- Send `Authorization: Bearer <token>`, where the token is the `__Host-api_manager_session` value from the login `Set-Cookie`; the login JSON response does not include it.

Notes:
- The API must be enabled and within its allowed hours (unless global admin).
- Users can only access APIs in their org that are assigned to them.

[↑ Back to TOC](#table-of-contents)

## Base path ownership
A base path belongs to one organisation. Matching is exact and case-sensitive: a request path matches `base_path` only when it equals it or continues with `/`, and the longest match wins.

Rules enforced on API create and update:
- A base path may not equal, contain, or sit inside a base path of **another** organisation. This comparison ignores case, so `/ACME/orders` is refused next to `/acme/orders`. The 409 response never names the other API.
- Nesting inside the **same** organisation is allowed (`/acme/orders` and `/acme/orders/v2`).
- Archived APIs keep their paths.
- The check only runs when the base path or the owning organisation actually changes. The check and the write run under the MariaDB named lock `api_base_path`, so concurrent requests cannot both pass it. If the lock can't be taken within 5 seconds, the API returns 503 and the change can be retried.

Overlaps that already exist (created before these checks, or written straight to the database):
- At startup the backend logs one `WARN base-path overlap across orgs` line per pair, with both API ids and organisations.
- The gateway refuses a request whose longest match belongs to a different organisation than a shorter matching base path. It answers 403 `BASE_PATH_OWNERSHIP_CONFLICT`, records the request against the outer (namespace-owning) API, and logs a `WARN base-path ownership conflict` line.
- To fix an overlap, a global admin changes the base path of one of the two APIs, or archives and renames it.

To list the overlapping pairs by hand (`JOB` installs use the `-<slug>` container suffix):

```bash
podman exec -i api-manager-mariadb sh -c 'mariadb -uroot -p"$MARIADB_ROOT_PASSWORD" api_manager' <<'SQL'
SELECT a.id AS outer_api_id, a.organization_id AS outer_org_id, a.base_path AS outer_path,
       b.id AS inner_api_id, b.organization_id AS inner_org_id, b.base_path AS inner_path
FROM api_definitions a
JOIN api_definitions b
  ON a.organization_id <> b.organization_id
 AND ((LOWER(a.base_path) = LOWER(b.base_path) AND a.id < b.id)
      OR LEFT(LOWER(b.base_path), CHAR_LENGTH(a.base_path) + 1) = CONCAT(LOWER(a.base_path), '/'))
ORDER BY a.id, b.id;
SQL
```

[↑ Back to TOC](#table-of-contents)

## Reports date range
All report endpoints accept optional `from` and `to` query params (ISO date or datetime).
- Example: `/reports/orgs/weekly?from=2025-01-01&to=2026-02-03`
- If omitted, the current week or month is used.
- The UI date picker fills `YYYY-MM-DD` and the text input keeps that format.

[↑ Back to TOC](#table-of-contents)

## Access windows schema note
The `access_windows` table in the DB does not have foreign keys because it is polymorphic:
- `subject_type` is `user` or `api`
- `subject_id` points to either `users.id` or `api_definitions.id`

MariaDB cannot enforce a single FK across multiple tables, so validation is handled in the app.

[↑ Back to TOC](#table-of-contents)

## TLS
- Public HTTPS is terminated by Caddy with `tls internal` (a local CA) for `admin.localhost`, `gw.localhost` and `localhost`. `skip_install_trust` keeps the CA out of any trust store, and `admin off` disables the Caddy admin API. The backend listens on plain HTTP inside the pod (admin API 3001, gateway 3002).
- The `api-manager-tls` and `api-manager-jwt` volumes are unused by the current units. They remain so existing purge scripts keep a stable volume list. Caddy certificates live in `api-manager-caddy-data`.

[↑ Back to TOC](#table-of-contents)

---

© 2026 API Manager contributors — Licensed under [CC BY-NC-SA 4.0](../LICENSE.md)
