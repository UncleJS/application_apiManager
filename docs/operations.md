# Operations Guide

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](../LICENSE)
[![Bun](https://img.shields.io/badge/Bun-runtime-000000?logo=bun&logoColor=white)](../backend/package.json)
[![Next.js](https://img.shields.io/badge/Next.js-16-000000?logo=nextdotjs&logoColor=white)](../frontend/package.json)
[![Podman Quadlet](https://img.shields.io/badge/Podman-Quadlet-892CA0?logo=podman&logoColor=white)](../quadlet/)
[![MariaDB 11.8](https://img.shields.io/badge/MariaDB-11.8_LTS-003545?logo=mariadb&logoColor=white)](../quadlet/api-manager-mariadb.container)

## Table of Contents

- [Quickstart (Podman Quadlet)](#quickstart-podman-quadlet)
- [Sessions](#sessions)
- [Login limits and passwords](#login-limits-and-passwords)
- [Errors and request limits](#errors-and-request-limits)
- [Health checks](#health-checks)
- [Service dependencies](#service-dependencies)
  - [Dependency graph](#dependency-graph)
  - [Restarting one service](#restarting-one-service)
  - [What install.sh restarts](#what-installsh-restarts)
- [Secrets](#secrets)
- [Database accounts](#database-accounts)
- [Database migrations](#database-migrations)
  - [Adding a migration](#adding-a-migration)
  - [Rules](#rules)
- [Container hardening](#container-hardening)
- [Image pinning](#image-pinning)
- [npm overrides (esbuild)](#npm-overrides-esbuild)
- [Backups and restore](#backups-and-restore)
- [Vulnerability scanning](#vulnerability-scanning)
- [Seed data (dev/test)](#seed-data-devtest)
- [Default admin (dev/test)](#default-admin-devtest)
- [phpMyAdmin login](#phpmyadmin-login)
- [Rebuild / remove](#rebuild--remove)
  - [install.sh vs rebuild.sh](#installsh-vs-rebuildsh)
  - [Rebuild and remove commands](#rebuild-and-remove-commands)
- [Environment variables](#environment-variables)
- [Ports](#ports)
- [Reverse proxy usage](#reverse-proxy-usage)
- [Gateway API tokens](#gateway-api-tokens)
- [Audit log](#audit-log)
- [Base path ownership](#base-path-ownership)
- [Reports date range](#reports-date-range)
- [Timestamps and UTC columns](#timestamps-and-utc-columns)
- [Access windows schema note](#access-windows-schema-note)
- [TLS and Caddy settings](#tls-and-caddy-settings)
- [Admin UI security headers](#admin-ui-security-headers)
- [Dev UI (next dev)](#dev-ui-next-dev)

## Quickstart (Podman Quadlet)
1. Copy `.env.example` to `.env`.
2. Run `scripts/install.sh`.
3. After code changes, use `scripts/rebuild.sh` (or `scripts/install.sh` when the change adds a migration or touches units or `.env`).
4. Open the UI:
   - Admin UI and admin API (`/api`): `https://admin.localhost:1100`
   - Gateway (proxied APIs only): `https://gw.localhost:1101`
   - phpMyAdmin (only when enabled): `https://pma.localhost:1102`
5. Sign in as `global-admin` with `BOOTSTRAP_ADMIN_PASSWORD`; the first login asks for a new password (see [Default admin (dev/test)](#default-admin-devtest)).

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
- On the admin API, clients can send the session token as the cookie or as `Authorization: Bearer <token>`. Gateway API tokens (`amgw_...`) are never accepted there (401 `INVALID_TOKEN`). On the gateway host, only `Authorization: Bearer <token>` is accepted: a gateway API token, or a session token while the deprecated `GATEWAY_ACCEPT_SESSION_TOKENS` is `true`. See [Gateway API tokens](#gateway-api-tokens).
- Idle timeout: 60 minutes. Hard max: 180 minutes. Last activity is written at most every `SESSION_TOUCH_INTERVAL_SECONDS` (default 60), so the idle timeout is accurate to within that interval.
- Revoked and expired sessions are deleted 24 hours after they end, by a timer that runs every `SESSION_PURGE_INTERVAL_SECONDS` (default 3600).
- Sessions are revoked when a user is archived, changes organization, changes role or gets a new password, and when an organization is archived (all its users). Users of an archived organization cannot log in, and their existing sessions are refused with 403 `ORG_ARCHIVED` on the admin API and the gateway. Archiving a user, moving a user to another org, or archiving an org also revokes their gateway API tokens.

API client usage:
- `POST https://admin.localhost:1100/api/auth/login` with JSON `{ "username": "...", "password": "..." }`, plus `Content-Type: application/json` and an `X-Requested-With` header (any value).
- Response sets the auth cookie and returns `{ "ok": true }`
- The login JSON body does **not** include the session token.
- Non-browser clients that want bearer auth on the admin API must extract the `__Host-api_manager_session` value from the `Set-Cookie` header, then send it as `Authorization: Bearer <token>`. For the gateway, use a gateway API token instead.

CSRF rules on the admin API (checked before authentication):
- `Sec-Fetch-Site`, when sent, must be `same-origin` or `none` (otherwise 403 `CROSS_SITE_REQUEST`).
- `Origin`, when sent, must equal `CORS_ORIGIN` (otherwise 403 `ORIGIN_MISMATCH`).
- `POST`, `PUT`, `PATCH` and `DELETE` need an `X-Requested-With` header (otherwise 403 `CSRF_HEADER_REQUIRED`).
- A request body must be `application/json` (otherwise 415 `UNSUPPORTED_MEDIA_TYPE`).
- Responses carry `Vary: Origin, Sec-Fetch-Site`.

[↑ Back to TOC](#table-of-contents)

## Login limits and passwords
Failed logins are counted in memory, per backend process, at three levels. A locked key answers 429 `RATE_LIMITED` with a `Retry-After` header, before the password is checked.

| Key | Failures | Window | First lock | Longest lock |
|-----|----------|--------|------------|--------------|
| Client address + username | 10 | 15 minutes | 15 minutes | 2 hours |
| Client address (any username) | 50 | 15 minutes | 15 minutes | 2 hours |
| Username (any address) | 30 | 15 minutes | 5 minutes | 1 hour |

- Each repeat lock of the same key doubles its length, up to the longest lock. The username lock is shorter so that an attacker cannot keep a real user locked out for long. A successful login clears the address + username and username counters, not the address counter.
- Known-good addresses: a successful login marks that address + username pair as trusted for 30 days. A trusted pair is not blocked by the username lock, and its own failures do not count toward it, so an attacker who locks an account from elsewhere cannot lock out its owner. The address + username limit still applies to the trusted pair. Each username keeps its 10 most recent trusted addresses.
- The client address is the TCP peer, or the last `X-Forwarded-For` hop when the peer is the in-pod Caddy. Earlier hops are client-supplied and ignored. IPv6 addresses are counted per /64, so rotating addresses inside one network share a limit.
- At most 10,000 keys are kept per level (and 10,000 trusted pairs); stale ones are swept with the session purge.
- Logins, failures, lockouts, logouts, session revokes and password changes are written to `audit_logs`. A failed login stores the username only when it belongs to an existing user; otherwise the row has `"unknownUser": true`, so a password typed into the username box is never logged. Attempts refused while locked are not written (only the lock itself is, once).

Passwords:
- Hashed with bcrypt, cost 12 (Bun's native implementation). Hashes made by the old bcryptjs library (`$2a$`, cost 10) still verify, and are rehashed to `$2b$` cost 12 at the next successful login.
- New passwords are 12 to 72 bytes. bcrypt ignores everything after 72 bytes, so longer new passwords are refused (400 `PASSWORD_TOO_LONG`), not truncated.
- Older passwords longer than 72 bytes still work: bcryptjs only used their first 72 bytes, and login and `currentPassword` accept up to 1024 characters and check those same first 72 bytes.
- `POST /api/auth/password` with `{ "currentPassword": "...", "newPassword": "..." }` changes the caller's own password. It signs out every other session of that user and keeps the current one. Wrong current passwords count only toward the address + username limit, so a username lock set by someone else does not block a signed-in user's password change.
- The 5th wrong current password on one session revokes that session: the answer is 401 `SESSION_REVOKED`, the cookie is cleared, and a `SESSION_REVOKE` audit row records `"reason": "password_change_failures"`. A correct current password resets the count. This follows a stolen session even when it moves between addresses.

[↑ Back to TOC](#table-of-contents)

## Errors and request limits
- Unexpected admin API errors answer 500 `{ "code": "INTERNAL_ERROR", "message": "Internal server error", "requestId": "..." }` with an `X-Request-Id` header. The details are only in the backend log, under the same request id: `podman logs <backend container> | grep <requestId>`.
- Validation errors (422) and unknown routes (404) keep their usual shapes.
- Admin API responses carry `Cache-Control: no-store`.
- Admin request bodies are limited to `ADMIN_MAX_REQUEST_BYTES` (default 1 MiB). The gateway listener accepts `PROXY_MAX_REQUEST_BYTES` plus 64 KiB; the proxy itself answers 413 `REQUEST_TOO_LARGE` above `PROXY_MAX_REQUEST_BYTES`.
- At most `PROXY_MAX_CONCURRENCY` (default 64) requests are proxied at once, and one client address (IPv6: one /64) may use at most a quarter of them. Counting requests still sending their body, at most four times `PROXY_MAX_CONCURRENCY` are accepted at once, which bounds the memory used by buffered bodies. More get 503 `PROXY_BUSY` with `Retry-After: 1`.
- A proxied request body must arrive within `PROXY_BODY_TIMEOUT_MS` (default 15000), or the gateway answers 408 `REQUEST_TIMEOUT` and closes the connection. The body is read before a global slot is taken, so slow uploads cannot fill the slots. Set it with `PROXY_MAX_REQUEST_BYTES` in mind: at the defaults, an upload near 10 MiB needs about 5.6 Mbit/s to finish in time.
- Every upstream request carries `X-Api-Manager-Gateway: 1`. A request that arrives at the gateway with that header has looped back through it and gets 508 `LOOP_DETECTED`.
- Every database connection runs `SET time_zone = '+00:00'`, so database-side timestamps are UTC whatever the server's zone.
- The backend refuses to start when a numeric setting is not a whole number in range, or when `SESSION_TOUCH_INTERVAL_SECONDS` is more than half of `SESSION_IDLE_SECONDS`. The log lists every problem.
- A bootstrap password shorter than 16 characters or longer than 72 bytes is only a startup warning. Bootstrap refuses to use it, and stops startup, only when it actually has to create `global-admin`.

[↑ Back to TOC](#table-of-contents)

## Health checks
Every container unit has a healthcheck with a start period, and `HealthOnFailure=kill`: a container that stays unhealthy is killed and systemd restarts it (`Restart=always`, `RestartSec=5`).
- MariaDB: the image's `healthcheck.sh --connect --innodb_initialized`. The unit uses `Notify=healthy`, so units ordered after it start only once MariaDB answers.
- Backend: HTTP `/readyz` inside the pod (database reachable).
- Frontend: HTTP root.
- Edge: HTTP `http://127.0.0.1:2080/healthz`, a site Caddy serves on the pod loopback only (never published), so the check proves Caddy is serving requests rather than just running.
- phpMyAdmin (when enabled): HTTP root on its pod-internal port 8080.
- Dev container: `bun --version`.

[↑ Back to TOC](#table-of-contents)

## Service dependencies
Every service can be restarted on its own without stopping the others. The pod is the only hard dependency; between the app services there is only start-up order.

### Dependency graph
- **Pod → every container: `BindsTo=` + `After=`.** Quadlet adds these for `Pod=`. Stopping or restarting the pod stops or restarts every container. That is the only dependency that carries a stop.
- **Pod exit policy: `ExitPolicy=continue`.** The pod and its published ports stay up while no container runs. With Quadlet's default (`stop`), the pod ended when its last container exited, and `BindsTo=` then stopped everything. That is why restarting MariaDB on its own, after a root password rotation, used to take the whole stack down.
- **Between services: `Wants=` + `After=` only.** Starting a service starts what it wants first, and `After=` on MariaDB waits for its healthcheck (`Notify=healthy`). Stopping or restarting a wanted service never stops or restarts the services that want it.
- **App containers: `StartWithPod=false`.** Starting the pod brings up MariaDB only. The backend, frontend, edge and phpMyAdmin are started by name: by `install.sh` (the backend only after the migrations), by `start.sh`, or at boot through `default.target`. They still stop with the pod.
- **Volumes: `Requires=` + `After=`.** Quadlet adds these for each `Volume=x.volume`. The volume units are one-shot services that only create the volume when it is missing, so this never restarts anything.

```mermaid
flowchart BT
  pod["api-manager-pod-pod.service<br/>(ExitPolicy=continue)"]
  db["api-manager-mariadb.service<br/>(Notify=healthy)"]
  be["api-manager-backend.service"]
  fe["api-manager-frontend.service"]
  edge["api-manager-edge.service"]
  pma["api-manager-phpmyadmin.service<br/>(opt-in)"]
  dbvol[("api-manager-db volume")]
  caddyvol[("caddy-config, caddy-data volumes")]

  db ==>|"BindsTo + After"| pod
  be ==>|"BindsTo + After"| pod
  fe ==>|"BindsTo + After"| pod
  edge ==>|"BindsTo + After"| pod
  pma ==>|"BindsTo + After"| pod
  pod -.->|"Wants (starts it with the pod)"| db
  be -.->|"Wants + After"| db
  pma -.->|"Wants + After"| db
  fe -.->|"Wants + After"| be
  edge -.->|"After only"| fe
  edge -.->|"Wants + After"| be
  db -->|"Requires + After"| dbvol
  edge -->|"Requires + After"| caddyvol
```

Thick arrows carry a stop or restart from the pod to the containers. Dotted arrows only order the start-up and pull the wanted unit in when it is down; a restart never travels along them.

| Unit | Before (in `[Unit]`, plus what Quadlet added) | Now |
|------|-----------------------------------------------|-----|
| Pod | Quadlet's default `--exit-policy stop`; `Wants=` every container | `ExitPolicy=continue`; `Wants=` MariaDB only |
| MariaDB | `Requires=` + `After=` pod; `BindsTo=` + `After=` pod (Quadlet) | `BindsTo=` + `After=` pod (Quadlet) only |
| Backend | `Requires=` + `After=` MariaDB; `BindsTo=` pod | `Wants=` + `After=` MariaDB; `BindsTo=` pod; `StartWithPod=false` |
| Frontend | `Requires=` + `After=` backend; `BindsTo=` pod | `Wants=` + `After=` backend; `BindsTo=` pod; `StartWithPod=false` |
| Edge | `Requires=` + `After=` frontend; `BindsTo=` pod | `Wants=` + `After=` backend, `After=` only frontend (so starting it never ends a dev UI); `BindsTo=` pod; `StartWithPod=false` |
| phpMyAdmin | `Requires=` + `After=` MariaDB; `BindsTo=` pod | `Wants=` + `After=` MariaDB; `BindsTo=` pod; `StartWithPod=false` |

Before, `Requires=` passed every stop and restart down the chain MariaDB → backend → frontend → edge. Restarting MariaDB restarted the whole app, and restarting the backend restarted the frontend and the edge.

[↑ Back to TOC](#table-of-contents)

### Restarting one service
```bash
systemctl --user restart api-manager-backend.service   # only the backend restarts
scripts/restart.sh backend                              # the same, then waits for its healthcheck
scripts/restart.sh mariadb                              # returns once MariaDB is healthy again
scripts/restart.sh                                      # the whole stack: stop.sh, then start.sh
```

How each service copes with a restart of what it uses:
- **MariaDB restarts:** the backend keeps running. `/readyz` answers `503 db_unavailable` until the database is back, and the connection pool then reconnects on its own. If MariaDB stays down for longer, the backend's healthcheck fails and, after about 90 s, `HealthOnFailure=kill` and `Restart=always` restart it; the restart pulls MariaDB in again (`Wants=`). At start-up the backend polls the database every 2 s (`DB_WAIT_RETRIES`, `DB_WAIT_DELAY_MS`), so it carries on within seconds of MariaDB answering. To keep MariaDB down on purpose, stop the backend (and phpMyAdmin) first.
- **Backend restarts:** the frontend and the edge keep running. The edge answers `502` for `/api` and the gateway until the backend is back.
- **Frontend or edge restarts:** nothing else is touched.

[↑ Back to TOC](#table-of-contents)

### What install.sh restarts
A re-run of `install.sh` restarts only the services that something changed for, and prints them at the end (`Restarted to apply changes: ...`). With nothing changed, it restarts nothing.

| Change | Restarts |
|--------|----------|
| Pod unit (published ports, phpMyAdmin port, exit policy) | the pod, and so every container |
| A container's unit file | that service |
| Backend or frontend source (`build.sh --if-changed` fingerprints the mode, path and content of the files in the build context, as listed by git and filtered by `.containerignore`; see the limitation in [scripts/README.md](../scripts/README.md)), or a running container whose image is not the one the tag points at (for example built by an earlier, failed run) | backend (after the migrations) or frontend |
| `.env.runtime` (non-secret settings) | backend |
| `MARIADB_ROOT_PASSWORD` | MariaDB only, after `ALTER USER` (see [Secrets](#secrets)) |
| `DB_PASSWORD` | backend (MariaDB reads it only when it initialises an empty volume) |
| `BOOTSTRAP_ADMIN_PASSWORD`, `BOOTSTRAP_ADMIN` | backend |
| The rendered Caddyfile | edge |
| `DB_MIGRATE_PASSWORD` | nothing: the migrate container is one-shot |

`scripts/rebuild.sh backend` (or `frontend`) rebuilds that image and restarts only that service. It does not run migrations; use `install.sh` when a change adds one.

[↑ Back to TOC](#table-of-contents)

## Secrets
`.env` in the repo checkout (mode 600, git-ignored) stays the single source of truth for every password. It has to: `uninstall.sh` removes the Podman secrets by default but keeps the volumes, so the passwords MariaDB was initialised with must survive somewhere. On every run `install.sh` derives two things from it:

- **Podman secrets** (values passed on stdin, never in argv), JOB-suffixed for job installs:

  | Secret | From `.env` | Mounted in |
  |--------|-------------|------------|
  | `api-manager-db-root-pw` | `MARIADB_ROOT_PASSWORD` | MariaDB only (`MARIADB_ROOT_PASSWORD_FILE`) |
  | `api-manager-db-app-pw` | `DB_PASSWORD` (= `MARIADB_PASSWORD`) | MariaDB (`MARIADB_PASSWORD_FILE`), backend and seed (`DB_PASSWORD_FILE`) |
  | `api-manager-db-migrate-pw` | `DB_MIGRATE_PASSWORD` | the one-shot migrate container only |
  | `api-manager-bootstrap-pw` | `BOOTSTRAP_ADMIN_PASSWORD` | backend, only while `BOOTSTRAP_ADMIN` is not `false`; removed otherwise |
  | `api-manager-pma-blowfish` | none: generated once by `install.sh` | phpMyAdmin, as `/etc/phpmyadmin/config.secret.inc.php` (mode 0440, group `www-data`); only while phpMyAdmin is enabled |

  Secrets are mounted as files under `/run/secrets/` (mode 0400, owned by the container's user), except the phpMyAdmin key. The backend reads any `*_FILE` variable in `backend/src/config.ts`; `drizzle.config.ts` does the same for the migrator.
- **`.env.runtime`**: the remaining, non-secret keys (mode 600, git-ignored), used as the units' `EnvironmentFile=`. A key is treated as secret when its name contains `PASSWORD`, `SECRET` or `TOKEN`, ends in `_PW`, or starts with `PMA_AUTH_`.

So `podman inspect` shows only file paths, never a password, and no container but MariaDB can read the root password. The scripts that need root (grants, backup, restore) run the `mariadb` client inside the MariaDB container and read the password there from the mounted secret, so it never appears in a host process's argv.

```mermaid
flowchart LR
  env[".env (repo, mode 600)"] -->|install.sh| rt[".env.runtime (no passwords)"]
  env -->|"podman secret create (stdin)"| sec["Podman secrets"]
  rt -->|EnvironmentFile| units["backend, MariaDB units"]
  sec -->|"Secret=, type=mount"| units
  sec -->|"--secret"| oneshot["migrate / seed one-shots"]
```

Changing a password: edit `.env` and re-run `scripts/install.sh`. It updates the secret and restarts what uses it. A changed `MARIADB_ROOT_PASSWORD` is first applied with `ALTER USER` (authenticated with the old secret while MariaDB is still running), unless MariaDB already accepts the new password (an earlier run changed it and failed before it stored the secret); then only the secret is updated. MariaDB alone is then restarted to mount the new secret, together with the other restarts, after the new units are installed; the app keeps running (see [Service dependencies](#service-dependencies)). If the run fails before that restart, the next run sees the container's outdated secret and restarts it. A root password changed in `.env` while MariaDB is stopped cannot be applied: set it back to the one MariaDB has, run `install.sh`, then change it with MariaDB running. App and migrator passwords are applied in the grants step.

[↑ Back to TOC](#table-of-contents)

## Database accounts
`install.sh` sets the accounts as root on every run (idempotent):

| Account | Host | Rights | Used by |
|---------|------|--------|---------|
| `root` | `localhost` only (`MARIADB_ROOT_HOST=localhost`) | all | `install.sh`, `backup.sh`, `restore.sh`, via `podman exec` |
| `DB_USER` (`api_manager`) | `%` (pod only) | `SELECT, INSERT, UPDATE, DELETE` on the app database | backend, seed |
| `DB_MIGRATE_USER` (`api_manager_migrate`) | `%` (pod only) | all privileges on the app database | the one-shot migrate container |
| `healthcheck` | loopback | `USAGE` | the image's `healthcheck.sh` |

Each run revokes everything from the app and migrator users before granting, so stale rights do not survive; any other account that still has rights on the app database (an old `DB_USER` after a rename) loses them, with a warning. `root@'%'`, which volumes created by older images still have, is dropped. MariaDB 11.8 runs with `--default-time-zone=+00:00`, `utf8mb4` and `utf8mb4_uca1400_ai_ci`, and `MARIADB_AUTO_UPGRADE=1` upgrades the system tables when an older data volume (11.4) is started with 11.8.

[↑ Back to TOC](#table-of-contents)

## Database migrations
Migrations live in `backend/src/db/migrations/`: one `NNNN_<name>.sql` per migration, `meta/_journal.json` (the order) and `meta/NNNN_snapshot.json` (the schema after that migration). `install.sh` applies them with `drizzle-kit migrate` in the one-shot migrate container, which records each applied file (a hash of its contents and the journal's `when`) in `__drizzle_migrations`.

- `backend/src/db/schema.ts` must describe exactly the schema that the migrations create on MariaDB 11.8: column names and types, nullability, defaults, index and key names, foreign keys (`RESTRICT`). `drizzle-kit generate` diffs `schema.ts` against the newest snapshot, so any drift between the two ends up in the next migration.
- Migrations 0000-0005 were written by hand. `meta/0005_snapshot.json` is the baseline: it was generated from `schema.ts` after `schema.ts` was checked against a database built by 0000-0005 (`SHOW CREATE TABLE` and `drizzle-kit pull`). There are no snapshots for 0000-0004; drizzle-kit does not need them.
- 0006 (`gateway_tokens`, `gateway_token_apis`, `access_logs.gateway_token_id`, indexed but deliberately without a foreign key so the column is added without an `ALGORITHM=COPY` rebuild of `access_logs`) was generated with `db:generate` as described below; 0007 (lookup rows for the token deny reasons and audit actions) with `db:generate --custom`.
- 0008 adds the index `idx_audit_org_time` on `audit_logs (organization_id, created_UTC)`, for reading one organisation's audit trail newest first (`WHERE organization_id = ? ORDER BY created_UTC DESC LIMIT n`) without a filesort over all its rows. It has the same shape and naming as `idx_access_org_time` on `access_logs`. An earlier `idx_audit_org` was declared in `schema.ts` but never created by a migration and was removed; the new index replaces that idea with the time column added. Because `organization_id` is its first column it also serves the `fk_audit_org` foreign key, and MariaDB drops the implicit single-column index it had made for that key (`SHOW INDEX FROM audit_logs` no longer lists `fk_audit_org`). MariaDB adds it in place (`ALGORITHM=INPLACE, LOCK=NONE`): audit writes go on while it builds. Generated with `db:generate`. To roll it back by hand, first add back an index for the foreign key (`CREATE INDEX fk_audit_org ON audit_logs (organization_id)`), then `DROP INDEX idx_audit_org_time ON audit_logs`; dropping it alone fails with error 1553 (needed in a foreign key constraint).
- 0009 adds two nullable columns to `audit_logs`: `target_id` (the id of the changed row; no foreign key, because it points at the table named by `entity_id`) and `changes_json` (the before/after values, see [Audit log](#audit-log)). It also adds the index `idx_audit_time (created_UTC)` for the newest-first list over all organisations. Both columns go at the end of the table, so MariaDB adds them instantly (`ALGORITHM=INSTANT`, no rebuild); the index is built in place while writes go on. Rows written before 0009 keep both columns `NULL`. Generated with `db:generate`. To roll it back by hand: `DROP INDEX idx_audit_time ON audit_logs`, then `ALTER TABLE audit_logs DROP COLUMN changes_json, DROP COLUMN target_id` (this drops the recorded before/after values).
- A dev or test database created from a pre-release build of the gateway-token branch has an older 0006 (with a foreign key on `access_logs.gateway_token_id`), which the current migrations do not undo. Reset it with `scripts/uninstall.sh --purge` and install again.

[↑ Back to TOC](#table-of-contents)

### Adding a migration
1. Change `backend/src/db/schema.ts`.
2. Rebuild the dev container (the sources are copied into the image) and generate the migration there. `--name` sets the file name. Run these from the repo root; under `JOB=<slug>` the container is `api-manager-dev-<slug>`, not `api-manager-dev`:

   ```bash
   scripts/dev.sh
   podman exec api-manager-dev sh -lc 'cd /workspace/backend && bun run db:generate --name add_session_label'
   ```

   With no schema change, drizzle-kit answers `No schema changes, nothing to migrate`. For a data-only migration (seed rows, an `UPDATE`), use `bun run db:generate --custom --name <name>`, which writes an empty SQL file for you to fill in.
3. Copy the three generated files out of the container into the repo:

   ```bash
   podman cp api-manager-dev:/workspace/backend/src/db/migrations/0006_add_session_label.sql backend/src/db/migrations/
   podman cp api-manager-dev:/workspace/backend/src/db/migrations/meta/0006_snapshot.json backend/src/db/migrations/meta/
   podman cp api-manager-dev:/workspace/backend/src/db/migrations/meta/_journal.json backend/src/db/migrations/meta/
   ```

4. Review the SQL. It should hold only the change you meant (`` ALTER TABLE `sessions` ADD `label` varchar(80); ``). Anything else means `schema.ts` and the snapshot had drifted apart; fix that first. You may edit a migration until it has been applied anywhere, for example to add MariaDB-specific options such as a collation, or `IF NOT EXISTS` so a re-run after a partial failure is safe. Keep the `--> statement-breakpoint` lines between statements.
5. Add a plain SQL comment at the top that says what the migration does and why. Do not add an SPDX header: migration files are left without one on purpose (see the licence note in the README), like 0000-0005.
6. Apply and test it: `scripts/install.sh` runs migrations (`rebuild.sh` does not). Commit the SQL file, the new snapshot and the journal together.

[↑ Back to TOC](#table-of-contents)

### Rules
- Never edit, rename, re-hash or delete a migration that has been applied anywhere, and never change its `when` in the journal. Existing databases record it in `__drizzle_migrations`, and `drizzle-kit migrate` only applies entries newer than the last one recorded. Fix a mistake with a new migration.
- Never edit a snapshot by hand. If a snapshot is wrong, regenerate it from a corrected `schema.ts`.
- `drizzle-kit migrate` on a database that is already up to date applies nothing.

[↑ Back to TOC](#table-of-contents)

## Container hardening
All containers run with `DropCapability=ALL`, `NoNewPrivileges=true`, a `Memory=` and `PidsLimit=` cap, `Timezone=UTC` and `LogDriver=journald`. The table lists what each one needed beyond that, and why.

| Container | User | Capabilities added | Read-only root | Writable paths | Why |
|-----------|------|--------------------|----------------|----------------|-----|
| MariaDB | `999:999` (`User=`/`Group=`) | none | yes | volume `/var/lib/mysql`, tmpfs `/run/mysqld` (socket, pid) and `/tmp` | Running as `mysql` from the start means the entrypoint never needs `SETUID`/`SETGID`/`CHOWN` to drop root. The data volume is created owned by 999 (`User=`/`Group=` in `api-manager-db.volume`). |
| Backend | `10001` (image) | none | yes | tmpfs `/tmp` (`HOME=/tmp` for bun's cache) | Code is root-owned and read-only; nothing is written at runtime. |
| Frontend | `nextjs` (image) | none | yes | tmpfs `/app/.next/cache`, `/tmp` | Next.js writes only its cache. |
| Edge (Caddy) | root in the user namespace | none | yes | volume `/data` (CA, certs), tmpfs `/config` and `/tmp`; `/etc/caddy` mounted read-only | Caddy listens on 1100-1102 inside the pod, above 1024, so it needs no `NET_BIND_SERVICE`. The binary's file capability is permitted-only, so it runs with all caps dropped and `NoNewPrivileges`. |
| phpMyAdmin (opt-in) | root, Apache workers `www-data` | `SETUID`, `SETGID` | no | container layer | Apache starts as root and switches its workers to `www-data`; without `SETUID`/`SETGID` the workers stay root. `APACHE_PORT=8080` removes the need for `NET_BIND_SERVICE`. The entrypoint edits `/etc/apache2` at start, so the root filesystem cannot be read-only. Without `DAC_OVERRIDE` it cannot write `/etc/phpmyadmin/config.secret.inc.php` (the cookie key `config.inc.php` requires), so that file comes from the secret `api-manager-pma-blowfish`. |
| Migrate, seed (one-shot) | `10001` | none | yes (`--read-only`) | tmpfs `/tmp` | `drizzle-kit` writes under `$HOME` (`/tmp`). |
| Backup/restore helpers (`busybox`) | root in the user namespace | none | no | the backups volume | `--network=none`; only reads/writes the backups volume. |
| Dev (isolated) | `bun` (1000) | none | no | container layer | Tests and tools write caches; not in the pod, no `.env`, no secrets. |

[↑ Back to TOC](#table-of-contents)

## Image pinning
Third-party images are pinned to patch tags, not `latest` and not a floating minor. A pinned tag never moves, so security patches only arrive when you bump the tag by hand (MariaDB stays on the 11.8 LTS line):

| Image | Tag | Where |
|-------|-----|-------|
| `docker.io/oven/bun` | `1.4.5-alpine` | `backend/Containerfile`, `frontend/Containerfile`, `Containerfile.dev`, `BUN_IMAGE` |
| `docker.io/library/mariadb` | `11.8.10` (11.8 LTS) | `quadlet/api-manager-mariadb.container`, `MARIADB_IMAGE` |
| `docker.io/library/caddy` | `2.11.9` | `quadlet/api-manager-edge.container`, `CADDY_IMAGE` |
| `docker.io/library/phpmyadmin` | `5.2.3` | `quadlet/api-manager-phpmyadmin.container`, `PHPMYADMIN_IMAGE` |
| `docker.io/library/busybox` | `1.37` | `BUSYBOX_IMAGE` (Caddyfile writes, backups) |
| `docker.io/aquasec/trivy` | `0.77.0` | `TRIVY_IMAGE` (`scan.sh`) |

To bump one:
1. Change the tag in every place listed above, and in `scripts/common.sh`.
2. Move the old tag into the "tags older installs pulled" part of `BASE_IMAGES` in `common.sh`, so `uninstall.sh` still cleans it up.
3. Re-run `scripts/install.sh` (it pulls, rebuilds, and restarts what changed), then `scripts/scan.sh` and the backend tests (`scripts/dev.sh`, then `bun test` in the dev container).
4. For MariaDB, stay on an LTS line and take a backup first (`scripts/backup.sh`); `MARIADB_AUTO_UPGRADE=1` upgrades the data directory on the first start.

OS package fixes in the bun images:
- The bun images run `apk upgrade --no-cache` (backend `base` stage, frontend `runner` stage, `Containerfile.dev`) because `oven/bun:1.4.5-alpine` still shipped Alpine packages with published fixes (busybox, openssl). Drop those lines once the bun image carries the fixes.
- Podman caches that layer, so a plain rebuild does not pick up newer Alpine packages. To refresh them, run `scripts/build.sh --no-cache` (rebuilds every layer and re-pulls the base images), then `scripts/scan.sh`.

[↑ Back to TOC](#table-of-contents)

## npm overrides (esbuild)
`backend/package.json` has `"overrides": { "esbuild": "0.28.2" }`. drizzle-kit 0.31 still depends on `@esbuild-kit/*`, which pins esbuild 0.18.20 and 0.19.12. Those binaries are built with an old Go toolchain and carry Go stdlib CVEs (2 CRITICAL, dozens of HIGH in Trivy). The override makes drizzle-kit use one current esbuild. Drop it when `bun install` without it no longer resolves an esbuild older than the fixed one (check `bun pm ls --all | grep esbuild`, then `scripts/scan.sh`). drizzle-kit is only in the `migrate` and dev images, not the runtime image.

[↑ Back to TOC](#table-of-contents)

## Backups and restore
`scripts/backup.sh` writes into the named volume `systemd-api-manager-backups` (JOB-suffixed for job installs), with UTC time stamps in the names:
- `db_<yyyy-MM-dd_HHmmss>.sql.gz`: `mariadb-dump --single-transaction` run with `podman exec` in the MariaDB container, gzipped in a `busybox` container.
- `caddy-data_<yyyy-MM-dd_HHmmss>.tar`: `podman volume export` of the Caddy data volume (internal CA and certificates).

`scripts/backup.sh --list` lists them. `scripts/restore.sh <file>` restores one: a database dump drops and re-creates the database with the app stopped meanwhile; a Caddy archive replaces the whole data volume with the edge stopped meanwhile. Every service that was running is started again. It asks for `YES` unless `--yes` is given.

To keep a copy outside Podman: `podman volume export systemd-api-manager-backups > api-manager-backups.tar`.

> `scripts/uninstall.sh --purge` deletes the backups volume with every backup in it.

[↑ Back to TOC](#table-of-contents)

## Vulnerability scanning
`scripts/scan.sh` runs Trivy in a container against the images the repo builds (`localhost/api-manager-*`). Images reach Trivy as `podman save` archives in its cache volume, so no Podman socket is shared. The vulnerability DB is downloaded once per run (30 minute timeout, from `TRIVY_DB_REPOSITORIES` in `common.sh`: the `mirror.gcr.io` copy, then GHCR) and every image is then scanned with `--skip-db-update`. By default it reports `HIGH` and `CRITICAL` findings and then removes the Trivy image and its cache volume; `--keep` keeps both for faster re-runs, `--fail` exits non-zero on findings, `--severity=` changes the levels.

[↑ Back to TOC](#table-of-contents)

## Seed data (dev/test)
`scripts/install.sh` reads seed flags from the root `.env` file.

Enable dev/test seed data during install:
- Set `SEED_DATA=true` in `.env`, then run `scripts/install.sh`.
- Install runs seed once in a one-shot container with `ALLOW_SEED=true`. The long-running production backend ignores `SEED_DATA` and `SEED_ACCESS_LOGS` unless that one-shot flag is set, so a leftover seed flag does not crash the API.
- Seeded users: `global-admin`, `acme-admin`, `acme-user`, `globex-admin`, `globex-user`.
- All seeded users share the same password from `SEED_USER_PASSWORD`. It is passed to the seed container on stdin, never as an environment variable.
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
- `BOOTSTRAP_ADMIN=false` (any case) turns the bootstrap admin off; `install.sh` then stops mounting the bootstrap secret and removes it.
- With `SEED_DATA=true`, `global-admin` is also part of the seeded user set and uses the shared seeded-user password described above.
- The bootstrap account is created only when no active global admin exists. A restart never re-activates, re-promotes or resets an existing `global-admin`, even if it was archived or demoted.
- `BOOTSTRAP_ADMIN_PASSWORD` must be 16 to 72 bytes (`scripts/install.sh` generates 32 characters when it is a placeholder).
- Upgrading: migration `0004_backend_hardening` sets `must_change_password` for an existing `global-admin` account, once, because it may still use the password from the env file. After the upgrade, that account must change its password at its next login.
- The bootstrap account must change its password at first login. Until then `GET /api/auth/me` returns `"mustChangePassword": true`, `POST /api/auth/password` and `POST /api/auth/logout` work, and every other admin route answers 403 `PASSWORD_CHANGE_REQUIRED` (gateway requests too).
- First login in the admin UI:
  1. Sign in at `/login` as `global-admin` with `BOOTSTRAP_ADMIN_PASSWORD`. The UI goes straight to `/change-password`. Opening any other admin page, or any 403 `PASSWORD_CHANGE_REQUIRED` answer, leads back there (with `returnTo` set to the page you asked for).
  2. Enter the current password, a new password (at least 12 characters and at most 72 bytes; multi-byte characters count more than once) and its confirmation. The page checks these before sending. Server errors show next to their field: a wrong current password on **Current password**, an unchanged or too long one on **New password**.
  3. After the change the UI re-reads `/api/auth/me` and continues to `returnTo` (a same-origin path only), or the dashboard. Other sessions of the account are signed out.
  - The only other way out is **Sign out**. Five wrong current passwords on one session end it, and the login page says so.
- Any user can change their own password later with **Change password** in the sidebar; it opens the same form, with **Cancel** back to the page they came from.
- In the UI, a 500 shows its `requestId` as "Reference: <id>" (see [Errors and request limits](#errors-and-request-limits)), and a locked login shows "Too many attempts, try again in N s" from `Retry-After`, with **Sign in** disabled until then.
- Changing `BOOTSTRAP_ADMIN_PASSWORD` does not rotate an existing `global-admin` password. Change it with `POST /api/auth/password`, or through the users API, which revokes that user's sessions.
- Locked out (no active global admin left)? Re-activate one in the database, for example `UPDATE users SET status_id = (SELECT id FROM user_statuses WHERE name = 'active') WHERE username = 'global-admin';`, run through `podman exec` in the MariaDB container.

[↑ Back to TOC](#table-of-contents)

## phpMyAdmin login
- Off by default. Enable with `ENABLE_PHPMYADMIN=true` in `.env` or `scripts/install.sh --enable-phpmyadmin`; turn it off with `scripts/install.sh --disable-phpmyadmin`, which stops the container, removes its unit and closes the port. The CLI flag is written back into `.env`.
- URL when enabled: `https://pma.localhost:1102` (127.0.0.1 only; plain `https://localhost:1102` redirects there).
- Caddy asks for HTTP basic auth first: `PMA_AUTH_USER` / `PMA_AUTH_PASSWORD` from `.env`. `install.sh` generates the password when it is a placeholder, and makes its bcrypt hash with `caddy hash-password` inside the Caddy image (password on stdin). The hash is cached in `.env` as `PMA_AUTH_HASH`, with a fingerprint of the password in `PMA_AUTH_HASH_FOR`, so it is only remade when the password changes.
- Then phpMyAdmin's own login form (cookie auth): use a MariaDB account, normally `MARIADB_USER` / `MARIADB_PASSWORD` from `.env`. Root can only log in from `localhost` inside the MariaDB container, so it is not usable here.

[↑ Back to TOC](#table-of-contents)

## Rebuild / remove
### install.sh vs rebuild.sh
- `scripts/install.sh` normalises the repo-local `.env`, writes `.env.runtime` and the secrets, installs the runtime Quadlet units, builds images, renders the Caddyfile, restarts whatever changed, sets the DB accounts, runs migrations, and optionally seeds. Re-run it after changing `.env`, units, the Caddyfile or migrations.
- `scripts/dev.sh` installs/rebuilds only the dev Quadlet and restarts the dev container.
- `scripts/rebuild.sh` rebuilds backend and/or frontend images and restarts those services. It does not run migrations.
- Neither script removes volumes or deletes data.

[↑ Back to TOC](#table-of-contents)

### Rebuild and remove commands
- Rebuild containers: `scripts/rebuild.sh`
- Stop services: `scripts/stop.sh`
- Remove services, containers, pod, secrets, `.env.runtime`, repo-built images and unused base images (keeps volumes and Quadlet units): `scripts/uninstall.sh`
- Also delete volumes: `scripts/uninstall.sh --purge` (asks you to type `YES` unless `JOB` is set)
- Also remove the Quadlet units: `scripts/uninstall.sh --remove-quadlets`
- Leave nothing behind: `scripts/uninstall.sh --purge --remove-quadlets`. Every run ends with a leftover check and exits non-zero if anything that should be gone remains.
- Parallel job install: `JOB=<slug> PORT_OFFSET=<n> scripts/uninstall.sh` targets only that job's install.
- Without `JOB`, `--purge` first asks you to type `YES`; any other answer aborts before anything is removed. Purge deletes the named volumes `api-manager-db`, `api-manager-caddy-config`, `api-manager-caddy-data` and `api-manager-backups` (all backups), plus the legacy `api-manager-tls`, `api-manager-jwt` and `api-manager-dev` volumes from older installs, including the `systemd-` prefixed copies when they exist.

[↑ Back to TOC](#table-of-contents)

## Environment variables
Create a `.env` file at repo root (see `.env.example`).
Scripts load `.env` automatically, even when run from `scripts/`. Containers never see `.env` itself: they get `.env.runtime` (no passwords) and the secrets described in [Secrets](#secrets).

Backend:
- `PORT` (internal backend port; Quadlet sets the pod-internal backend port)
- `DB_HOST` (default `127.0.0.1`)
- `DB_PORT` (default: the standard MariaDB port, pod-internal only)
- `DB_USER` (default `api_manager`)
- `DB_PASSWORD` or `DB_PASSWORD_FILE` (the units use the file)
- `DB_DATABASE` (default `api_manager`)
- `BOOTSTRAP_ADMIN` (default `true`; `false` in any case disables it)
- `BOOTSTRAP_ADMIN_PASSWORD` or `BOOTSTRAP_ADMIN_PASSWORD_FILE` (must be non-default, 16 to 72 bytes, when bootstrap admin is enabled; a bad value is a warning until bootstrap has to create the account)
- `SEED_DATA` (default `false`)
- `SEED_ACCESS_LOGS` (default `false`)
- `CORS_ORIGIN` (default `https://admin.localhost:1100`): the admin origin, used by CORS, the CSRF `Origin` check and the gateway's login redirect
- `PORT` (default `3001`): admin API listener; `GATEWAY_PORT` (default `3002`): gateway listener. Both are pod-internal.
- `DB_WAIT_RETRIES` (default `60`)
- `DB_WAIT_DELAY_MS` (default `2000`)
- `SESSION_IDLE_SECONDS` (default `3600`)
- `SESSION_HARD_MAX_SECONDS` (default `10800`)
- `ACCESS_WINDOW_TZ` (default `Africa/Johannesburg`): the IANA time zone access windows are evaluated in (see [Access windows schema note](#access-windows-schema-note)). The backend refuses to start on an unknown name; fixed offsets such as `+02:00` are refused too. `install.sh` writes the default into `.env` when the key is missing.
- `PROXY_MAX_REQUEST_BYTES` (also Caddy's `request_body max_size` on the gateway host), `PROXY_MAX_RESPONSE_BYTES`
- `PROXY_TIMEOUT_MS` (default `30000`)
- `PROXY_MAX_CONCURRENCY` (default `64`): proxied requests in flight at once; one client may use a quarter
- `PROXY_BODY_TIMEOUT_MS` (default `15000`): deadline for reading a proxied request body (408 after it)
- `ADMIN_MAX_REQUEST_BYTES` (default `1048576`): largest admin API request body
- `SESSION_TOUCH_INTERVAL_SECONDS` (default `60`, at most half of `SESSION_IDLE_SECONDS`), `SESSION_PURGE_INTERVAL_SECONDS` (default `3600`)
- `GATEWAY_ORIGIN` (optional, e.g. `https://gw.localhost:1101`): its host is refused as a proxy target. `*.localhost` hosts are refused anyway.
- `GATEWAY_TOKEN_MAX_TTL_DAYS` (default `90`, 1 to 3650): the longest lifetime of a gateway API token.
- `GATEWAY_TOKEN_RETENTION_DAYS` (default `180`, 0 to 3650): days after which revoked or expired gateway API tokens are deleted automatically; `0` never deletes them (see [Gateway API tokens](#gateway-api-tokens)).
- `GATEWAY_ACCEPT_SESSION_TOKENS` (default `true`, **deprecated**): whether the gateway still accepts session tokens as bearer tokens. Set it to `false` once all clients use gateway API tokens; a later release will make `false` the default.

Setup script:
- `MARIADB_ROOT_PASSWORD` (required; root password, secret for MariaDB only)
- `DB_ROOT_PASSWORD` (compatibility alias present in `.env.example`)
- `DB_MIGRATE_USER`, `DB_MIGRATE_PASSWORD` (migrator account, see [Database accounts](#database-accounts))
- `ENABLE_PHPMYADMIN`, `PMA_AUTH_USER`, `PMA_AUTH_PASSWORD` (phpMyAdmin and its basic auth)

Frontend:
- None. The UI always calls same-origin `/api`; `NEXT_PUBLIC_API_URL` is no longer read and can be removed from older `.env` files.

[↑ Back to TOC](#table-of-contents)

## Ports
Registered range `1100-1109`; the numbers live in `scripts/common.sh`.
All published ports listen on `127.0.0.1` only.
- Admin host (UI + `/api`): `1100`
- Gateway host (proxied APIs): `1101`
- phpMyAdmin (`pma.localhost`): `1102` (only when enabled)
- Pod-internal only: frontend 3000, admin API 3001, gateway 3002, MariaDB 3306, phpMyAdmin 8080, Caddy health 2080

[↑ Back to TOC](#table-of-contents)

## Reverse proxy usage
Requests to the gateway host `https://gw.localhost:1101` are routed by longest-prefix match on `base_path`.
The suffix after `base_path` is appended to `target_url`.
Each configured `base_path` must be globally unique across all organisations.

Gateway authentication is bearer-only: send `Authorization: Bearer <gateway API token>` (see [Gateway API tokens](#gateway-api-tokens)). The gateway never reads cookies, and Caddy strips any `Cookie` header on that host. Session tokens are still accepted while the deprecated `GATEWAY_ACCEPT_SESSION_TOKENS` is `true` (the default).

Proxied responses are treated as untrusted:
- Forced: `Content-Security-Policy: sandbox; default-src 'none'; frame-ancestors 'none'`, `X-Content-Type-Options: nosniff`, `Cross-Origin-Resource-Policy: same-origin`.
- Dropped from upstream: `Set-Cookie`, `Content-Security-Policy*`, `Access-Control-*`, `Cross-Origin-*`, `Service-Worker-Allowed`, `Clear-Site-Data`, `Refresh`, `Link`, `NEL`, `Report-To`, `Reporting-Endpoints`, `Alt-Svc`, `Accept-CH`, `Critical-CH`, `Strict-Transport-Security` and hop-by-hop headers.
- The forced headers are on every gateway response, including errors; Caddy also sets the CSP and CORP on the gateway host.

Browser login flow:
- If a restricted API is opened in a browser without a token, the user is redirected to the admin host's `/login` (`https://admin.localhost:1100/login`).
- Browsers do not send a bearer token by themselves, so restricted APIs are meant for API clients; public APIs work in a browser.

API client flow:
- Create a gateway API token on the admin host's **API tokens** page, or with `POST https://admin.localhost:1100/api/tokens`, and send it to the gateway as `Authorization: Bearer <token>`.
- Deprecated, while `GATEWAY_ACCEPT_SESSION_TOKENS=true`: `POST https://admin.localhost:1100/api/auth/login` returns `{ ok: true }` and sets the auth cookie; the session token from `Set-Cookie` also works as the bearer token.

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
```bash
curl -k --resolve gw.localhost:1101:127.0.0.1 -H "Authorization: Bearer amgw_..." \
  https://gw.localhost:1101/acme/orders/123
```

Notes:
- The API must be enabled and within its allowed hours (unless global admin).
- Users can only access APIs in their org that are assigned to them.

[↑ Back to TOC](#table-of-contents)

## Gateway API tokens
A gateway API token lets a client call chosen APIs on the gateway host without a session. It belongs to one user and is limited to the APIs picked when it was made.

Format and storage:
- `amgw_<12 hex>_<43 base64url chars>` (256 random bits after the prefix). `amgw_<12 hex>` is the public prefix, shown in lists and logs; the rest is the secret.
- The full token is returned **once**, in the create response, and shown once in the UI with a copy button. Only its SHA-256 hash is stored; the gateway finds the row by prefix and compares hashes in constant time.
- Access logs record the token id (`access_logs.gateway_token_id`), never the token. Create and revoke are audit-logged (`GATEWAY_TOKEN_CREATE`, `GATEWAY_TOKEN_REVOKE`) with the id and prefix only.

Effective access is the token's scopes **intersected with** what the owner may do now, checked on every request:
- The API must be in the token's scope, even for a public API and for a global admin's token (403 `TOKEN_SCOPE_DENIED`).
- Then the owner's normal rules apply: own org, API assignment, enabled, access windows. Removing a user's permission for an API stops their tokens for it at once.
- `last_used_at_utc` is written at most once a minute per token, and only for requests that pass every check; refused attempts do not touch it.
- Each token may hold at most a quarter of `PROXY_MAX_CONCURRENCY` requests in flight, like each client address.

| Request | Result |
|---|---|
| `amgw_` token, unknown prefix or wrong secret | 401 `INVALID_TOKEN` |
| Token revoked | 401 `TOKEN_REVOKED` |
| Token expired | 401 `TOKEN_EXPIRED` |
| Owner archived | 403 `USER_ARCHIVED` |
| Owner's org archived | 403 `ORG_ARCHIVED` |
| Owner moved to another org | 401 `INVALID_TOKEN` (the token is also revoked when the move is saved) |
| Owner must change their password | 403 `PASSWORD_CHANGE_REQUIRED` |
| API not in the token's scope | 403 `TOKEN_SCOPE_DENIED` |
| In scope | the normal checks for the owner (assignment, org, enabled, windows) |
| Session token, `GATEWAY_ACCEPT_SESSION_TOKENS=false` | 401 `SESSION_TOKEN_NOT_ACCEPTED` |
| Session token, `GATEWAY_ACCEPT_SESSION_TOKENS=true` (deprecated default) | the normal session checks |
| `amgw_` token on the admin API (cookie or bearer) | 401 `INVALID_TOKEN`, before any lookup |

Lifetime:
- Send `ttlDays` (whole days, 1 to `GATEWAY_TOKEN_MAX_TTL_DAYS`, default maximum 90); the server adds it to its own clock. The UI does this, offering 7, 30, 60, 90, 180 and 365 days up to that maximum, so a fast or slow browser clock cannot push a token past the limit.
- API clients may send an absolute `expiresAt` instead (exactly one of the two). It may be at most `GATEWAY_TOKEN_MAX_TTL_DAYS` days ahead; up to 10 minutes past that is clamped to the maximum (clock skew), further is 400.
- Archiving a user, moving a user to another org, an admin password reset (`PUT /api/users/:id` with `password`), or archiving an org revokes their tokens; the user cases are audited as `GATEWAY_TOKEN_REVOKE` with the count and reason. A role change keeps them; access is re-checked per request anyway.
- A user's own password change keeps their tokens unless they tick **Also revoke my API tokens** (API: `"revokeApiTokens": true` on `POST /api/auth/password`). It is unchecked by default so a routine change does not break their clients.
- A user may have at most 50 active tokens (409 `TOKEN_LIMIT`). The count and the insert run in one transaction that first locks the owner's `users` row; it also re-checks that the owner is still active, in an active org and in the caller's org (403 `USER_ARCHIVED`, 403 `ORG_ARCHIVED`, 401 `INVALID_TOKEN`). Concurrent creates cannot exceed the limit, and no token slips through while its owner is being archived or moved.

Compromised account: resetting the password is not enough if the attacker made gateway API tokens. An admin's password reset revokes all of the user's tokens. Otherwise revoke them explicitly: the user ticks **Also revoke my API tokens** when changing their password, or an admin revokes each token on the **API tokens** page (`POST /api/tokens/:id/revoke`; find them with `GET /api/tokens?userId=<id>`), or archives the user. Then look up the token ids in `access_logs.gateway_token_id` to see what they were used for.

Purging old tokens: revoked and expired rows are kept for a while (for the lists and the audit trail), then deleted automatically.
- The backend's housekeeping timer (the one that purges sessions: at startup, then every `SESSION_PURGE_INTERVAL_SECONDS`, default 3600) deletes tokens revoked, or expired, more than `GATEWAY_TOKEN_RETENTION_DAYS` days ago (default 180), together with their scope rows in `gateway_token_apis`. `GATEWAY_TOKEN_RETENTION_DAYS=0` turns the purge off. A token that ended inside the window stays listed as `revoked` or `expired`.
- It works in batches of 500 tokens. Each batch is one short transaction that locks only those token rows, deletes their scopes, then the tokens. It never locks `users` rows, so it does not hold up token creation.
- It can deadlock with a bulk token revoke (user or org archive, an admin password reset or move to another org, a password change that revokes tokens), because those lock the same rows through the user or org index in the opposite order. MariaDB then rolls one side back. Every bulk revoke runs in one transaction with the rest of its change (status, sessions), so a user or org is never left archived with open tokens: the change commits whole or not at all. The transaction is re-run once on a deadlock, and the backend logs `transaction deadlock (1213), InnoDB rolled back; retrying once` each time; a second deadlock in a row returns an error (500) and changes nothing, and the admin can retry. A purge batch that loses is re-run, or picked up on the next run.
- Org archive locks the org's users rows before the org row, the same order as token create, so the two cannot deadlock.
- Runs never overlap: while one is still going, the next timer tick is skipped (and logged). On shutdown the purge stops after the batch in progress, and the backend waits at most 10 seconds for it before closing the database pool, well inside systemd's 30 second stop timeout.
- A value that is not a whole number of days (`0.5`, `30d`) stops the backend at startup instead of turning the purge off.
- When it deleted anything it logs `Purged <n> gateway API token(s) revoked or expired more than <days> day(s) ago`. A failure is logged as `gateway token purge failed: ...` and retried on the next run; the backend keeps running. No audit row is written: the purge is not done by a user.
- `access_logs.gateway_token_id` is indexed but has no foreign key, so access log rows stay (the id then points at nothing).

To purge on demand (for example after lowering the retention, without waiting for the timer), restart the backend: the first run happens at startup. Or run the same deletes by hand, scopes first (`180` is the retention in days):

```sql
DELETE a FROM gateway_token_apis a JOIN gateway_tokens t ON a.token_id = t.id
  WHERE (t.revoked_UTC IS NOT NULL AND t.revoked_UTC < UTC_TIMESTAMP() - INTERVAL 180 DAY)
     OR t.expires_UTC < UTC_TIMESTAMP() - INTERVAL 180 DAY;
DELETE FROM gateway_tokens
  WHERE (revoked_UTC IS NOT NULL AND revoked_UTC < UTC_TIMESTAMP() - INTERVAL 180 DAY)
     OR expires_UTC < UTC_TIMESTAMP() - INTERVAL 180 DAY;
```

Admin API (session auth only; all `POST` rules of the admin API apply):

| Method and path | Who | Does |
|---|---|---|
| `GET /api/tokens/mine` | any user | Own tokens: `{ items, max_ttl_days }` |
| `GET /api/tokens/scopes` | any user | APIs the caller may put in a token: enabled APIs of their own org that they may call (global admins: all enabled APIs) |
| `POST /api/tokens` | any user | Body `{ "name", "apiIds": [..], "ttlDays": 30 }`, or `"expiresAt": "2026-12-31T00:00:00Z"` instead of `ttlDays`. 201 `{ id, token, token_prefix, expires_at_utc }`. 403 `FORBIDDEN` with `details.apiIds` when an API is out of reach; 400 on a bad name or expiry; 409 `TOKEN_LIMIT` |
| `POST /api/tokens/:id/revoke` | owner, or an admin who manages the owner | Sets `revoked_at_utc`. Revoking twice is a no-op. Someone else's token answers 404 to non-admins |
| `GET /api/tokens` | `global_admin` (`?orgId=`, `?userId=`, `?limit=`), `org_admin` (tokens issued in their org to plain users, and their own) | Tokens in the caller's scope. The org is the token's, not the owner's current one: a user who moved does not show their old org's tokens to the new org's admin |

List items carry `id`, `name`, `token_prefix`, `user_id`, `username`, `organization_id`, `organization_name`, `apis` (`id`, `name`, `base_path`), `state` (`active`, `expired` or `revoked`) and the `*_at_utc` times. They never carry the token or its hash.

Migrating clients off session tokens:
1. Create a gateway API token for each client and switch it to `Authorization: Bearer amgw_...`.
2. Watch the access logs: rows without a `gateway_token_id` and with a user are session-token calls.
3. Set `GATEWAY_ACCEPT_SESSION_TOKENS=false` in `.env` and run `scripts/install.sh` (it rewrites `.env.runtime`). A later release will make `false` the default.

[↑ Back to TOC](#table-of-contents)

## Audit log
Every change made through the admin API writes one row to `audit_logs`, after the change has committed. Logins, logouts and lockouts are recorded too.

Each row holds:
- `created_UTC`: when, in UTC.
- `user_id`: who did it (the signed-in user; `NULL` for a failed login with an unknown username).
- `organization_id`: the organisation the row belongs to. Org admins see the rows of their own organisation.
- `action_id`: what happened (`audit_actions.code`, e.g. `USER_UPDATE`, `ORG_ARCHIVE`, `GATEWAY_TOKEN_CREATE`).
- `entity_id` and `target_id`: the kind of row that changed (`audit_entities.name`: `user`, `org`, `api`, `window`, `permission`, `gateway_token`, `session`, `auth`) and its id. `target_id` is `NULL` when there is no single row (a failed login).
- `metadata_json`: context such as a reason or a count of revoked tokens.
- `changes_json`: the before and after values of the fields the action changed, as `{"field": {"before": x, "after": y}}`.

How before/after values are recorded:
- The old values are read in the same transaction as the change, with the row locked (`SELECT ... FOR UPDATE`). A concurrent edit cannot slip in between, so `before` is exactly what the change replaced.
- Only fields whose value changed are stored. A create has `before: null` for each field, a removal `after: null`. Field names are the API's (`name`, `status`, `role`, `organizationId`, `revokedUtc`, ...). Lookups are stored by name (`"archived"`, `"org_admin"`), not by id. Times are ISO 8601 UTC with `Z`.
- Secrets never reach the log. A field whose name contains `password`, `hash` or `secret`, or is exactly `token`, is recorded as changed with both values `"[REDACTED]"` (or `null` when it was or became empty). The same rule redacts such keys in `metadata_json`.
- A value longer than 500 characters is cut and ends with `…`. If all changes together exceed 16,000 characters, only the field names are kept, with values `"[TRUNCATED]"`.
- Events that change no data (login, logout, a refused login) have `changes_json = NULL`, as do rows written before migration 0009.
- Moving a user or an API to another organisation writes two `USER_UPDATE`/`API_UPDATE` rows, one per organisation, so each org admin sees the move. `organizationId` shows in full in both rows. The source row keeps the old values of the other changed fields and hides the new ones (`"[REDACTED]"`); the destination row does the reverse. A global admin sees both rows, so has the full before and after. The admin UI shows a hidden side as `(hidden)`.
- The "must change password" flag is recorded as `forcedChange`: a key containing `password` would always be redacted.

Reading it:
- `GET /api/audit-logs` lists rows newest first. Global admins see every row; org admins see their own organisation's rows; plain users get 403.
- Filters: `orgId` (global admins only), `userId` (the actor), `action`, `entity`, `targetId`, `from` (inclusive) and `to` (exclusive). `from` and `to` are ISO 8601 instants with `Z` or an offset.
- Paging: `limit` (default 50, max 200) and `cursor`. Pass the `next_cursor` of the previous page; it is `null` on the last page. The cursor is the position of the last row (`created_UTC`, `id`), so rows written while you page are neither repeated nor skipped.
- Each item is `{ id, created_at_utc, organization_id, organization_name, user_id, username, action, entity, target_id, metadata, changes }`.
- `GET /api/audit-logs/actions` lists the action codes, for a filter.
- The admin UI shows the same list under **Audit log** (global and org admins). Times are in your local time as `yyyy-MM-dd HH:mm:ss`, and each row shows `field: before → after`. Secret fields read "changed (hidden)".

Rows are never updated or deleted by the app, and there is no automatic retention. To trim old rows, delete by `created_UTC` in batches during a quiet period.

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
All report endpoints accept optional `from` and `to` query params. Ranges are compared in UTC and include both ends (to the second).
- `yyyy-MM-dd`: a whole UTC day. `from` is `00:00:00Z` of that day, `to` is `23:59:59Z`.
  Example: `/reports/orgs/weekly?from=2025-01-01&to=2026-02-03`
- An ISO 8601 instant with `Z` or an offset, e.g. `2026-12-05T22:00:00.000Z` or `2026-12-06T00:00:00+02:00`. Offsets are converted to UTC. Use this to ask for a local day: a viewer in UTC+2 sends `from=2026-12-05T22:00:00Z&to=2026-12-06T21:59:59Z` for 2026-12-06.
- A date-time without a zone (`2026-12-06T10:00:00`) is ambiguous and answers 400, as do impossible dates.
- `to` alone: a date-only `to` means that UTC day; an instant `to` needs `from` too (otherwise 400 `from is required when to is an ISO 8601 instant`). `from` alone runs to now.
- If omitted, the current UTC week (ISO, Monday first) or UTC month is used.
- Timestamps in report and list responses are ISO 8601 UTC with `Z` (e.g. `2026-12-06T10:15:30.000Z`).

[↑ Back to TOC](#table-of-contents)

## Timestamps and UTC columns
- Every date/time column is stored in UTC and named with the `_UTC` suffix: `created_UTC`, `updated_UTC`, `last_activity_UTC`, `expires_UTC`, `revoked_UTC`. Each pooled DB connection sets `time_zone = '+00:00'`, and the app writes UTC values it computes itself.
- Migration `0005_utc_column_names` renamed the old `*_at_utc` / `*_utc` columns with `RENAME COLUMN IF EXISTS`, so data and indexes are kept and a re-run does nothing. It runs in the migrate container like the others, on the next `install.sh` (`rebuild.sh` does not run migrations).
- The API JSON keys did not change: responses still carry `created_at_utc`, `updated_at_utc`, `last_activity_utc`, `expires_at_utc` and `revoked_at_utc`, as ISO 8601 with `Z`.
- `access_windows.start_time` / `end_time` are wall-clock times in `ACCESS_WINDOW_TZ`, not UTC instants, so they keep their names.

```mermaid
erDiagram
  organizations ||--o{ users : has
  organizations ||--o{ api_definitions : owns
  users ||--o{ sessions : opens
  users ||--o{ user_api_permissions : granted
  api_definitions ||--o{ user_api_permissions : grants
  users ||--o{ access_logs : makes
  api_definitions ||--o{ access_logs : receives
  organizations {
    int id PK
    string name
    datetime created_UTC
    datetime updated_UTC
  }
  users {
    int id PK
    int organization_id FK
    string username
    datetime created_UTC
    datetime updated_UTC
  }
  api_definitions {
    int id PK
    int organization_id FK
    string base_path
    datetime created_UTC
    datetime updated_UTC
  }
  user_api_permissions {
    int user_id FK
    int api_id FK
    datetime created_UTC
  }
  access_windows {
    int id PK
    string subject_type
    int subject_id
    time start_time "local, ACCESS_WINDOW_TZ"
    time end_time "local, ACCESS_WINDOW_TZ"
    datetime created_UTC
  }
  access_logs {
    int id PK
    int user_id FK
    int api_id FK
    datetime created_UTC
  }
  sessions {
    int id PK
    int user_id FK
    datetime created_UTC
    datetime last_activity_UTC
    datetime expires_UTC
    datetime revoked_UTC
  }
  audit_logs {
    int id PK
    int organization_id FK
    int user_id FK
    int action_id FK
    int entity_id FK
    int target_id
    text metadata_json
    text changes_json
    datetime created_UTC
  }
```

[↑ Back to TOC](#table-of-contents)

## Access windows schema note
The `access_windows` table in the DB does not have foreign keys because it is polymorphic:
- `subject_type` is `user` or `api`
- `subject_id` points to either `users.id` or `api_definitions.id`

MariaDB cannot enforce a single FK across multiple tables, so validation is handled in the app.

A window is a day of week plus `start_time` and `end_time`, in the wall-clock time of `ACCESS_WINDOW_TZ` (default `Africa/Johannesburg`). Evaluation follows that zone's DST: with `Europe/Berlin`, a 08:00-17:00 window opens at 06:00Z in summer and 07:00Z in winter. On the fall-back night the repeated hour matches twice; on the spring-forward night the skipped hour never matches. `GET /api/auth/me` returns the zone as `accessWindowTimeZone`, and `GET /api/windows` returns it as `timeZone` next to `items`, so the UI can label window times.

[↑ Back to TOC](#table-of-contents)

## TLS and Caddy settings
- Public HTTPS is terminated by Caddy with `tls internal` (a local CA) for `admin.localhost`, `gw.localhost`, `pma.localhost` and `localhost`. `skip_install_trust` keeps the CA out of any trust store, and `admin off` disables the Caddy admin API. The backend listens on plain HTTP inside the pod (admin API 3001, gateway 3002).
- Caddy's CA and certificates live in the `api-manager-caddy-data` volume (backed up by `scripts/backup.sh`). The old `api-manager-tls` and `api-manager-jwt` volumes are gone; `uninstall.sh --purge` still removes them from older installs.
- The Caddyfile in `infra/caddy/` is rendered by `install.sh` (ports, request size, phpMyAdmin site), checked with `caddy validate`, and written into the `api-manager-caddy-config` volume only when it changed; the edge restarts then.
- Server settings: HTTP/1.1 and HTTP/2 only (the pod publishes TCP only, so no HTTP/3 and no `Alt-Svc` header), timeouts `read_header 10s`, `read_body 60s`, `write 90s` (admin and phpMyAdmin only), `idle 2m`. The gateway listener has no write timeout: `PROXY_TIMEOUT_MS` is an idle timeout on the upstream socket, so a slow but live upstream can take longer than any fixed limit, and the backend already ends a stalled one.
- Admin host: `encode zstd gzip`, request bodies up to 2 MB. Gateway host: request bodies up to `PROXY_MAX_REQUEST_BYTES`, no compression (proxied bodies pass through as they are). phpMyAdmin: up to 64 MB for imports.
- Every site drops the `Server` header and writes a JSON access log to stdout, which ends up in the journal (`scripts/logs.sh edge`).

[↑ Back to TOC](#table-of-contents)

## Admin UI security headers
- **Content Security Policy.** Next sets it per request in `frontend/proxy.ts`, with a fresh nonce for the inline theme script and `'strict-dynamic'` for the app's chunks. The nonce reaches the page in an `X-Nonce` request header; Caddy strips any `X-Nonce` a client sends. Responses that come back without a CSP (API JSON, static files) get a strict fallback from Caddy: `default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`.
- **Violation reports** go to `/csp-report` on the same origin. The frontend logs one line per report (`scripts/logs.sh frontend`, look for `csp-violation`) with only the directive name and the blocked resource's origin or a keyword such as `inline` or `eval`; anything else is logged as `-`. Bodies over 8 KiB are ignored, and logging is rate-limited per client and overall.
- **Trusted Types** are enforced: the CSP carries `require-trusted-types-for 'script'` and `trusted-types default`, so a page may create only the `default` policy, and every plain string that reaches a DOM XSS sink goes through it. The policy (`frontend/lib/trustedTypes.ts`, inlined in `<head>` with the nonce before any other script) lets through only:
  - script URLs on this origin under `/_next/static/` (Next's chunk loader sets `script.src`). An off-origin `assetPrefix` or CDN for Next's assets would be refused; using one needs this check widened first;
  - exactly `<script></script>` and exactly the text of the layout's inline `<head>` script, the two HTML strings React writes with `innerHTML` when the root layout remounts on the client (for example "Try again" on the global error page).

  Everything else (other script URLs, all other HTML, all script text) gets `null` from the policy, so the browser blocks the sink with a `TypeError` ("This document requires 'TrustedHTML' assignment", or `TrustedScriptURL`, `TrustedScript`) and files a violation report to `/csp-report`. The policy never throws on purpose: an exception thrown inside a policy reaches the caller without any violation event or report. Next's own `nextjs` policy (Pages Router only) and `nextjs#bundler` (webpack builds only) are not used by this app (App Router, Turbopack build), so they are not allowed. The e2e suite fails on any CSP or Trusted Types violation and on any uncaught page error, from the page and from the frontend log.
- **Turning Trusted Types off in an emergency.** If a release breaks a page with Trusted Types errors (`csp-violation enforce directive=require-trusted-types-for` in `scripts/logs.sh frontend`, or a `TypeError` about a `Trusted...` assignment in the browser console):
  1. In `frontend/lib/trustedTypes.ts`, set `TRUSTED_TYPES_MODE` to `"report-only"`. The directives then move to `Content-Security-Policy-Report-Only`, so the same strings are still reported but nothing is blocked. `"off"` drops the directives and the policy altogether. The rest of the CSP stays enforced either way.
  2. Rebuild and restart the frontend: `scripts/rebuild.sh frontend` (add `JOB=<slug> PORT_OFFSET=<n>` for a job install).
  3. Check: `curl -skI https://admin.localhost:1100/login | grep -i '^content-security-policy'` shows no `require-trusted-types-for` in the enforced header.
  4. Fix the cause (or allow it in a narrow, named policy listed in `TRUSTED_TYPES_POLICIES`), then set the mode back to `"enforce"`.
- **Sign-out.** A successful `POST /api/auth/logout` also gets `Clear-Site-Data: "cache"`, which drops this origin's HTTP cache. It does not send `"cookies"` (that clears cookies for the whole registrable domain; the backend already expires its own session cookie) or `"storage"` (that would wipe the saved theme).
- **Other headers** on the admin host: `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin` and a `Permissions-Policy` that turns off unused browser features, on top of `nosniff`, `Referrer-Policy: no-referrer` and `X-Frame-Options: DENY` on every site.
- **Error pages.** The app has its own `not-found` and `global-error` pages styled with classes, because Next's built-in ones use inline style attributes that the CSP blocks.

[↑ Back to TOC](#table-of-contents)

## Dev UI (next dev)
`scripts/dev.sh --ui` runs `next dev` for the admin UI against the installed, running stack:

```mermaid
flowchart LR
  B[Browser] -->|https admin.localhost:1100| C[Caddy edge]
  C -->|/api/*| K[backend :3001]
  C -->|everything else| D["dev UI :3000 (next dev)"]
  F[production frontend :3000] -. stopped while dev UI runs .- D
```

- **How.** `quadlet/api-manager-dev-ui.container` joins the app pod, listens on 3000 (the frontend's port) and has `Conflicts=` the frontend unit, so starting one stops the other. It runs the dev image (`Containerfile.dev`, non-root, all capabilities dropped, no `.env`, no secrets). `scripts/dev.sh --ui` installs the unit, rebuilds the image and starts it. Anything that starts the production frontend ends the dev UI: `scripts/dev.sh --ui-stop`, `scripts/start.sh`, `scripts/restart.sh` (no arguments, and `frontend`), `scripts/rebuild.sh frontend` and `scripts/install.sh` (which lists the stop in its summary). Starting or restarting the edge does not (it only has `After=` the frontend). The unit is installed by `dev.sh --ui` only, never by `install.sh`; `uninstall.sh`, `stop.sh` and `logs.sh dev-ui` know it. The frontend unit has `SuccessExitStatus=143`, so the production frontend stopped by `--ui` shows as `inactive`, not `failed`.
- **Why behind Caddy, not a rewrite.** The backend's CSRF check wants `Origin` to equal the admin origin, and the session cookie is a `Secure`, host-only `__Host-` cookie of the admin host. Serving `next dev` at its own port with `/api` rewrites would change both. Behind Caddy the browser uses `https://admin.localhost:<web port>`, so API paths, cookies and `Origin` are identical to production, and the production build contains no dev rewrite or proxy code.
- **Edits.** Sources are copied into the image (no bind mounts); rerun `scripts/dev.sh --ui` after a change. HMR works between a browser and edits made inside the container only. `next.config.mjs` sets `allowedDevOrigins: ["admin.localhost"]`, which only `next dev` reads.
- **What dev relaxes (and only in dev).** When `NODE_ENV=development` (set by `next dev`, never in a `next build`/`next start` production image), `frontend/proxy.ts` adds `'unsafe-eval'` to `script-src` plus `style-src-attr 'unsafe-inline'` and `style-src-elem 'self' 'unsafe-inline'`, and `frontend/lib/trustedTypes.ts` makes the `default` policy's `createScript` pass its input. Reason: Turbopack's dev runtime wraps modules in `eval()`, and the dev indicator and error overlay inject `<style>` elements and style attributes without the nonce. Trusted Types stay enforced in dev for script URLs and HTML, so app code that breaks them is still caught. The production CSP and policy are unchanged; `frontend/lib/trustedTypes.test.ts` checks that they contain no `unsafe-*` and refuse script text.
- **Known dev noise.** The HMR WebSocket may be refused by a headless Chromium in a container with `ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS`; in that case pages still work but do not hot-reload.

[↑ Back to TOC](#table-of-contents)

---

© 2026 UncleJS — Licensed under [AGPL-3.0-or-later](https://www.gnu.org/licenses/agpl-3.0.txt)
