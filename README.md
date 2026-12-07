# API Manager

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](LICENSE)
[![Bun](https://img.shields.io/badge/Bun-runtime-000000?logo=bun&logoColor=white)](backend/package.json)
[![Elysia](https://img.shields.io/badge/Elysia-backend-f472b6)](backend/package.json)
[![Next.js](https://img.shields.io/badge/Next.js-16-000000?logo=nextdotjs&logoColor=white)](frontend/package.json)
[![MariaDB](https://img.shields.io/badge/MariaDB-11.8_LTS-003545?logo=mariadb&logoColor=white)](quadlet/api-manager-mariadb.container)
[![Podman Quadlet](https://img.shields.io/badge/Podman-Quadlet-892CA0?logo=podman&logoColor=white)](quadlet/)

API gateway and admin console for managing proxied APIs with org-level access control, session auth, and usage reporting.

## Table of Contents

- [Overview](#overview)
- [Key Features](#key-features)
- [Repository Structure](#repository-structure)
- [Requirements](#requirements)
- [Quickstart](#quickstart)
- [Scripts](#scripts)
- [Local Development](#local-development)
  - [Dev UI (next dev)](#dev-ui-next-dev)
- [Environment Variables](#environment-variables)
- [Ports](#ports)
- [Authentication](#authentication)
- [Seeded dev/test users](#seeded-devtest-users)
- [Documentation](#documentation)
- [Current Gaps](#current-gaps)
- [License](#license)

## Overview
This project includes:
- A backend reverse proxy and admin API (`backend/`) built with **Bun + Elysia + Drizzle ORM** (TypeScript).
- A **Next.js 16 App Router** (React 19) admin UI (`frontend/`) with Tailwind high-contrast dark theme for orgs, users, APIs, permissions, windows, reports, and active sessions.
- Rootless **Podman + systemd Quadlet** infrastructure (`quadlet/`) with MariaDB, backend, frontend, optional phpMyAdmin, and Caddy for HTTPS edge serving.
- Caddy owns the HTTPS ports (bound to 127.0.0.1 only); the backend runs two internal-only HTTP listeners inside the pod: the admin API and the gateway.
- Two hosts keep untrusted upstream content away from the admin session:
  - `https://admin.localhost:1100`: the admin UI, and the admin API under `/api`.
  - `https://gw.localhost:1101`: proxied APIs only (no admin routes, no UI, no session cookie).
- OpenAPI spec at `/api/openapi.json` and Swagger UI at `/api/docs` on the admin host when `DOCS_ENABLED=true`.

[↑ Back to TOC](#table-of-contents)

## Key Features
- Longest-prefix reverse proxy routing from `base_path` to `target_url`.
- API `base_path` values are globally unique across all organisations.
- Role-based access control (`global_admin`, `org_admin`, `user`).
- DB-backed sessions with the host-only cookie `__Host-api_manager_session` on the admin host, and bearer token support using the same session token on the admin API.
- Scoped, revocable gateway API tokens (`amgw_...`): each one is limited to chosen APIs and has an expiry; only its SHA-256 hash is stored. Users manage their own on the **API tokens** page; admins list and revoke the tokens in their scope.
- Proxied responses are sandboxed: forced `Content-Security-Policy: sandbox`, `nosniff` and `Cross-Origin-Resource-Policy`, with dangerous upstream headers dropped.
- CSRF defence on the admin API (Fetch Metadata, Origin check, `X-Requested-With`, JSON-only bodies).
- Time-window access constraints for APIs and users.
- Access and audit logging with report endpoints.
- Archive/unarchive workflow (no delete endpoints).

[↑ Back to TOC](#table-of-contents)

## Repository Structure
- `backend/`: Bun + Elysia + Drizzle ORM API/proxy
- `frontend/`: Next.js 16 App Router (React 19) admin UI
- `quadlet/`: Podman Quadlet pod/volume/container units (systemd user services)
- `infra/`: Caddyfile templates (seeded into the Caddy config volume by `install.sh`)
- `scripts/`: install/build/start/stop/restart/rebuild/uninstall/dev/logs/seed/backup/restore/scan helpers; shared names and ports live in `scripts/common.sh`
- `docs/`: operations and plan guides
- `e2e/`: Playwright end-to-end suite and its container runner (`e2e/run.sh`)
- `Containerfile.dev`: Bun dev container (`oven/bun:1.4.5-alpine`, isolated: not in the pod, no `.env`, no secrets)

[↑ Back to TOC](#table-of-contents)

## Requirements
- Podman (rootless) + `systemd --user` (RHEL 10 / Fedora recommended)
- Project runtimes run in containers; host commands are limited to Podman/systemd helper scripts.

[↑ Back to TOC](#table-of-contents)

## Quickstart
1. Copy env template:
```bash
cp .env.example .env
# edit .env — set MARIADB_* and review generated/bootstrap values
```
2. Install runtime Quadlet units, create volumes, seed Caddy config, enable linger, start pod:
```bash
scripts/install.sh
```
   For the separate dev container workflow, run `scripts/dev.sh`.
   
3. Open:
   - Admin UI: `https://admin.localhost:1100` (admin API under `/api`, Swagger at `/api/docs` when `DOCS_ENABLED=true`)
   - Gateway (proxied APIs): `https://gw.localhost:1101`
   - phpMyAdmin: `https://pma.localhost:1102` only after `scripts/install.sh --enable-phpmyadmin`, behind basic auth (`PMA_AUTH_USER` / `PMA_AUTH_PASSWORD` in `.env`)
4. Sign in as `global-admin` with `BOOTSTRAP_ADMIN_PASSWORD` from `.env`. The first login asks you to set a new password before anything else (see [Authentication](#authentication)).

Notes:
- Certificates come from Caddy's internal CA and are not trusted by the browser; accept the warning once per host.
- `*.localhost` names resolve to loopback in modern browsers. For `curl`, pass `--resolve admin.localhost:1100:127.0.0.1` (and the same for `gw.localhost:1101`).
- Plain `https://localhost:1100` and `https://localhost:1101` redirect to the admin and gateway hosts.
- After code changes, use `scripts/rebuild.sh` to rebuild images and restart.
- `scripts/install.sh` does not install the dev Quadlet; use `scripts/dev.sh` for local development.
- To stop: `scripts/stop.sh`
- To remove: `scripts/uninstall.sh` (see [Scripts](#scripts) below).

[↑ Back to TOC](#table-of-contents)

## Scripts
All lifecycle and helper scripts live in `scripts/`. They drive only `podman` and `systemctl --user`; `.env` normalisation is plain bash, so no host interpreter is needed. Details, options and examples are in [scripts/README.md](scripts/README.md). Shared names and ports live in `scripts/common.sh`.

| Script | Purpose |
|--------|---------|
| `scripts/install.sh` | Check prerequisites, normalise `.env`, build images, copy Quadlet units to `~/.config/containers/systemd/`, start the pod, migrate and optionally seed. Writes the Podman secrets and `.env.runtime`, sets least-privilege DB accounts, and on re-runs restarts only what changed. Options: `--enable-linger`, `--no-linger`, `--enable-phpmyadmin`, `--disable-phpmyadmin` |
| `scripts/build.sh` | Build or rebuild the backend (runtime and migrate targets) and frontend images |
| `scripts/start.sh` | Start the pod and services, then print the URLs |
| `scripts/stop.sh` | Stop the pod and services |
| `scripts/restart.sh [service...]` | Stop, then start everything; or restart only the named services (`mariadb`, `backend`, `frontend`, `edge`, `phpmyadmin`) |
| `scripts/rebuild.sh [backend\|frontend]` | Rebuild images and restart only those services |
| `scripts/uninstall.sh` | Remove services, containers, pod, repo-built images and build layers, unused base images and leftover state. Keeps volumes and Quadlet units unless `--purge` (asks you to type `YES` unless `JOB` is set) or `--remove-quadlets` is given. It ends with a leftover check and exits non-zero if anything that should be gone remains; with both flags nothing from the install is left. `JOB=<slug> PORT_OFFSET=<n>` targets a parallel job install |
| `scripts/dev.sh [--ui\|--ui-stop]` | Build the isolated dev container image and restart the dev unit. `--ui` also runs `next dev` in the pod in place of the production frontend (see [Dev UI](#dev-ui-next-dev)); `--ui-stop` puts the frontend back |
| `scripts/logs.sh [service]` | Follow service logs |
| `scripts/seed.sh` | Run the one-shot seed |
| `scripts/backup.sh` | Dump the database and archive Caddy's data into the backups volume (`--list` shows them) |
| `scripts/restore.sh [--yes] <file>` | Restore a database dump or Caddy archive from the backups volume |
| `scripts/scan.sh` | Scan the repo-built images with Trivy in a container; removes Trivy afterwards unless `--keep` |
| `scripts/common.sh` | Shared names and ports, sourced by the other scripts (not run directly) |

[↑ Back to TOC](#table-of-contents)

## Local Development
All project runtimes run inside the dev container. It runs as the non-root `bun` user, outside the pod, with no `.env` and no secrets, so it cannot reach the runtime database. Build/start it with:
```bash
scripts/dev.sh
```

Then run commands inside the container:
```bash
# Backend tests
podman exec api-manager-dev sh -lc 'cd /workspace/backend && bun test'

# Frontend tests
podman exec api-manager-dev sh -lc 'cd /workspace/frontend && bun test'
```

Common commands. Never run `bun`, `npm` or `node` on the host; use `podman exec` into the dev container. The dev image holds a copy of the source, so run `scripts/dev.sh` again after editing.
```bash
# Backend build and lint
podman exec api-manager-dev sh -lc 'cd /workspace/backend && bun run build && bun run lint'

# Frontend lint, typecheck and build
podman exec api-manager-dev sh -lc 'cd /workspace/frontend && bun run lint --max-warnings=0 && bunx tsc --noEmit && bun run build'
```

The frontend tests run as a viewer in `America/New_York` with the `en_US` locale (preloaded by `frontend/bunfig.toml`), so a date shown in the browser's locale format or without the UTC-to-local conversion fails them.

Seed the runtime DB with `scripts/seed.sh` on the host (it runs a one-shot container in the pod).

End-to-end tests (Playwright, in a throwaway container joined to the pod) run against a fresh install, because they log in as the bootstrap `global-admin` and change its first password:
```bash
JOB=e2e PORT_OFFSET=3000 scripts/install.sh --no-linger
JOB=e2e PORT_OFFSET=3000 e2e/run.sh            # removes the Playwright image afterwards unless --keep-image
JOB=e2e PORT_OFFSET=3000 scripts/uninstall.sh --purge --remove-quadlets
```

The suite changes the bootstrap admin's password to `E2E_ADMIN_NEW_PASSWORD` (12 characters to 64 bytes). If that is not set, `e2e/run.sh` generates one, saves it to `e2e/.last-admin-password` (mode 600, gitignored) and prints only that path, so the admin can still sign in after the run. It never replaces an existing file: if one is there, the run stops and asks you to reuse it with `E2E_ADMIN_NEW_PASSWORD="$(cat e2e/.last-admin-password)" JOB=e2e PORT_OFFSET=3000 e2e/run.sh`. The run fails on any CSP or Trusted Types violation or uncaught page error, seen in the page or reported to `/csp-report` in the frontend log, and also when the frontend log cannot be read. `uninstall.sh --purge` deletes `e2e/.last-admin-password` together with the database it belongs to; without `--purge` it is kept.

### Dev UI (next dev)
To work on the admin UI with `next dev` against the real backend, install and start the stack as usual, then:
```bash
scripts/dev.sh --ui        # builds the dev image, runs `next dev` in the pod instead of the production frontend
scripts/dev.sh --ui-stop   # production frontend back
```
The dev UI is served at the usual admin URL (`https://admin.localhost:1100`), through the same Caddy as in production: `/api/*` goes to the backend, everything else to `next dev`. So the paths, the `__Host-` session cookie and the CSRF `Origin` check behave exactly as in production, and no rewrite or extra config exists in the production build. The sources are baked into the image (no bind mounts), so rerun `scripts/dev.sh --ui` after editing; HMR only reloads changes made inside the container. Details, and what dev relaxes in the CSP: [docs/operations.md](docs/operations.md#dev-ui-next-dev).

[↑ Back to TOC](#table-of-contents)

## Environment Variables
Set env in root `.env` (see `.env.example`). `.env` stays the source of truth; containers never read it. `install.sh` turns the passwords into Podman secrets (mounted as `*_FILE`) and writes the rest to `.env.runtime`. See [docs/operations.md](docs/operations.md#secrets).

Important values:
- `MARIADB_DATABASE`, `MARIADB_USER`, `MARIADB_PASSWORD`, `MARIADB_ROOT_PASSWORD`: database credentials. Only the MariaDB container gets the root password.
- `DB_MIGRATE_USER`, `DB_MIGRATE_PASSWORD`: the migrator account (all rights on the app database, used only by the one-shot migrate container). The app user gets `SELECT`, `INSERT`, `UPDATE` and `DELETE` only.
- `BOOTSTRAP_ADMIN` (`false` in any case turns it off) and `BOOTSTRAP_ADMIN_PASSWORD`: the bootstrap admin password must not be a default; `install.sh` generates one if the file still has a placeholder.
- `ENABLE_PHPMYADMIN`, `PMA_AUTH_USER`, `PMA_AUTH_PASSWORD`: phpMyAdmin and the basic auth in front of it.
- `CORS_ORIGIN=https://admin.localhost:1100`: the admin origin. CORS and the CSRF `Origin` check accept only this origin, and the gateway's HTML login redirect points here. `install.sh` keeps it on the published web port.
- `NEXT_PUBLIC_API_URL` is no longer used: the UI always calls same-origin `/api`. Remove it from older `.env` files.
- `SESSION_IDLE_SECONDS`, `SESSION_HARD_MAX_SECONDS`
- `GATEWAY_TOKEN_MAX_TTL_DAYS` (default `90`, 1 to 3650): the longest lifetime a gateway API token may be given.
- `GATEWAY_TOKEN_RETENTION_DAYS` (default `180`, 0 to 3650): revoked or expired gateway API tokens are deleted automatically this many days after they ended; `0` keeps them forever. See [docs/operations.md](docs/operations.md#gateway-api-tokens).
- `GATEWAY_ACCEPT_SESSION_TOKENS` (default `true`, **deprecated**): whether the gateway still accepts session tokens. Set it to `false` once clients use gateway API tokens.
- `ACCESS_WINDOW_TZ` (default `Africa/Johannesburg`): IANA time zone of access windows, DST included. An unknown name stops the backend at startup. See [docs/operations.md](docs/operations.md#access-windows-schema-note).
- `SEED_DATA`, `SEED_ACCESS_LOGS`

[↑ Back to TOC](#table-of-contents)

## Ports
Registered range: `1100-1109` (`PORT_RANGE` in `scripts/common.sh`).
All published ports listen on `127.0.0.1` only (`PublishPort=127.0.0.1:<port>:<port>`).
- `1100` admin host `https://admin.localhost:1100`: UI, and the admin API under `/api` (Caddy HTTPS)
- `1101` gateway host `https://gw.localhost:1101`: proxied APIs only (Caddy HTTPS)
- `1102` phpMyAdmin host `https://pma.localhost:1102` (via Caddy HTTPS with basic auth, opt-in; the pod unit carries `#PublishPort=127.0.0.1:1102:1102` commented out and `install.sh --enable-phpmyadmin` enables it)
- Pod-internal only (never published): frontend 3000, backend admin API 3001, backend gateway 3002, MariaDB 3306, phpMyAdmin 8080, Caddy health 2080

If you moved from an older install, update bookmarks, API clients and upstream callers: admin API calls now go to `https://admin.localhost:1100/api/...`, proxied API calls to `https://gw.localhost:1101/...`, and a custom `CORS_ORIGIN` must be the admin origin. A second copy can run beside the main install with `JOB=<slug> PORT_OFFSET=<n>` (every published port becomes its base port + `PORT_OFFSET`) (see [scripts/README.md](scripts/README.md#shared-names-and-ports-commonsh)).

[↑ Back to TOC](#table-of-contents)

## Authentication
- Browser/admin sessions: cookie `__Host-api_manager_session` (`Secure`, `HttpOnly`, `SameSite=Strict`, `Path=/`, no `Domain`), so it belongs to the admin host only.
- Login: `POST https://admin.localhost:1100/api/auth/login` with a JSON body `{ "username", "password" }`. The response returns `{ ok: true }` and sets the cookie.
- CSRF rules on the admin API (checked before authentication):
  - `Sec-Fetch-Site`, when sent, must be `same-origin` or `none`.
  - `Origin`, when sent, must equal `CORS_ORIGIN`.
  - `POST`, `PUT`, `PATCH` and `DELETE` must send an `X-Requested-With` header (any value; the UI sends `XMLHttpRequest`), and a body must be `Content-Type: application/json`.
  - Responses carry `Vary: Origin, Sec-Fetch-Site`.
- Gateway (`https://gw.localhost:1101`) authentication is **bearer-only**: send `Authorization: Bearer <gateway API token>`. The session cookie is never accepted on the gateway, and Caddy strips any `Cookie` header there. Public APIs need no token. A browser that opens a non-public API without a token is redirected to the admin host's `/login`.
- Gateway API tokens: create one on the **API tokens** page (or `POST /api/tokens`), choose the APIs it may call and when it expires (at most `GATEWAY_TOKEN_MAX_TTL_DAYS`, default 90). The token (`amgw_<12 hex>_<43 chars>`) is shown **once**; only its SHA-256 hash is stored. A request with it is allowed only when the API is in the token's scope **and** the owner may still call that API today, so removing a permission, archiving the user or org, an admin password reset, or revoking the token stops it at once. A user changing their own password can tick **Also revoke my API tokens**. Gateway tokens are never accepted on the admin API. Details: [docs/operations.md](docs/operations.md#gateway-api-tokens).
- **Deprecated:** session tokens on the gateway. While `GATEWAY_ACCEPT_SESSION_TOKENS=true` (the default, kept for existing clients), the gateway still accepts a session token taken from the login `Set-Cookie`. Move clients to gateway API tokens and set it to `false`; a later release will turn it off by default.

```bash
# The token comes from the API tokens page; it is shown only once.
TOKEN='amgw_...'
curl -sk --resolve gw.localhost:1101:127.0.0.1 -H "Authorization: Bearer $TOKEN" \
  https://gw.localhost:1101/acme/orders/123
```
- Seeded/default passwords must be set to non-placeholder values before use.
- Failed logins are limited per address + username, per address and per username; a locked login answers 429 `RATE_LIMITED` with `Retry-After`. The login page then shows "Too many attempts, try again in N s" and keeps **Sign in** disabled until the wait is over.
- Change your own password: `POST /api/auth/password` with `{ "currentPassword", "newPassword" }` (12 to 72 bytes). Your other sessions are signed out. In the admin UI, use **Change password** in the sidebar (page `/change-password`).
- The bootstrap `global-admin` must change its password first: `GET /api/auth/me` returns `"mustChangePassword": true`, and other admin routes answer 403 `PASSWORD_CHANGE_REQUIRED` until it does. This also applies once to an existing `global-admin` after upgrading (migration 0004).
- First login in the admin UI: after signing in, such an account goes straight to `/change-password` (any admin page, or any 403 `PASSWORD_CHANGE_REQUIRED`, also leads there). Enter the current password, the new one (12 characters to 72 bytes) and the confirmation; errors show next to the field they belong to. After the change the UI continues to the page you came from. Five wrong current passwords end the session, and the login page says why. Details: [docs/operations.md](docs/operations.md#default-admin-devtest).
- `GET /api/auth/me` also returns `accessWindowTimeZone` (the `ACCESS_WINDOW_TZ` value), and `GET /api/windows` returns it as `timeZone`, so the UI can show which zone window times are in.
- Timestamps: the DB stores UTC in `*_UTC` columns (migration 0005 renamed them, keeping data). API responses keep their `*_at_utc` keys, as ISO 8601 with `Z`. Report `from`/`to` take `yyyy-MM-dd` (a UTC day) or an instant with `Z` or an offset; see [docs/operations.md](docs/operations.md#reports-date-range).
- Unexpected errors answer 500 `INTERNAL_ERROR` with a `requestId` that matches the backend log line. Details are in [docs/operations.md](docs/operations.md#errors-and-request-limits).
- Public HTTPS is terminated by Caddy; the backend itself is internal HTTP-only inside the pod.

[↑ Back to TOC](#table-of-contents)

## Seeded dev/test users
When `SEED_DATA=true`, the seed script creates these users:
- `global-admin`
- `acme-admin`
- `acme-user`
- `globex-admin`
- `globex-user`

All seeded users share one password from `SEED_USER_PASSWORD`, or `BOOTSTRAP_ADMIN_PASSWORD` when the seed password is unset. Known defaults are refused. The production image ignores seed flags on the long-running process. `scripts/install.sh` and `scripts/seed.sh` pass `ALLOW_SEED=true` only for the one-shot seed.

When you run `scripts/install.sh` with `SEED_DATA=true`, the script auto-generates `SEED_USER_PASSWORD` in `.env` if it is blank or still set to a placeholder value.

[↑ Back to TOC](#table-of-contents)

## Documentation
- [Operations guide](docs/operations.md)
- [Scripts reference](scripts/README.md)
- [QA and test strategy](docs/qa-test-strategy.md)
- [Agent instructions](AGENTS.md)

[↑ Back to TOC](#table-of-contents)

## Current Gaps
- Containerized stack validation depends on a valid local `.env`; helper scripts now normalize required aliases, but a real non-placeholder database/root password policy is still recommended.

[↑ Back to TOC](#table-of-contents)

## License
Copyright (C) 2026 UncleJS. This program is free software: you can redistribute it and/or modify it under the terms of the GNU Affero General Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later version.

The full text is in [LICENSE](LICENSE). Source files carry an `SPDX-License-Identifier: AGPL-3.0-or-later` header; the SQL migrations in `backend/src/db/migrations/` are left without one because Drizzle records a hash of their contents.

[↑ Back to TOC](#table-of-contents)

---

© 2026 UncleJS — Licensed under [AGPL-3.0-or-later](https://www.gnu.org/licenses/agpl-3.0.txt)
