# Scripts

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](../LICENSE)
[![Podman Quadlet](https://img.shields.io/badge/Podman-Quadlet-892CA0?logo=podman&logoColor=white)](../quadlet/)
[![Shell: Bash](https://img.shields.io/badge/shell-Bash-4EAA25?logo=gnubash&logoColor=white)](common.sh)

## Table of Contents

- [Overview](#overview)
- [Lifecycle scripts](#lifecycle-scripts)
  - [`install.sh`](#installsh)
  - [`build.sh`](#buildsh)
  - [`start.sh`](#startsh)
  - [`stop.sh`](#stopsh)
  - [`restart.sh`](#restartsh)
  - [`rebuild.sh`](#rebuildsh)
  - [`uninstall.sh`](#uninstallsh)
- [Operations scripts](#operations-scripts)
  - [`backup.sh`](#backupsh)
  - [`restore.sh`](#restoresh)
  - [`scan.sh`](#scansh)
- [Shared names and ports (common.sh)](#shared-names-and-ports-commonsh)
- [Development scripts](#development-scripts)
  - [`dev.sh`](#devsh)
  - [`logs.sh`](#logssh)
  - [`seed.sh`](#seedsh)
- [Environment variables](#environment-variables)
- [Typical workflow](#typical-workflow)

---

## Overview

Bash scripts for managing the API Manager application lifecycle.
They work from any directory: each one changes to the repo root first. They only call `podman` and `systemctl --user`; every build, migration, dump and scan runs in a container.

**Requirements (host OS):**
- `podman` — rootless container runtime
- `systemd` user session (lingering via `loginctl enable-linger $USER` is optional, for boot persistence)
- `.env` at repo root — copy from `.env.example` and fill in values before first run

[↑ Back to TOC](#table-of-contents)

---

## Lifecycle scripts

Run these in order for a fresh installation.

### `install.sh`

First-time setup, and the way to apply any later change. Idempotent: a re-run restarts only what changed.

**What it does:**
1. Checks prerequisites (rootless `podman`, systemd user session, `.env`)
2. Asks about systemd user linger, or honours `--enable-linger` / `--no-linger`
3. Normalises `.env`: fills aliases (`DB_*` ← `MARIADB_*`), points `CORS_ORIGIN` at the admin host, sets `ACCESS_WINDOW_TZ=Africa/Johannesburg` when it is missing, and generates strong passwords (plain bash, from `/dev/urandom`) for the MariaDB root, app and migrator accounts, `BOOTSTRAP_ADMIN_PASSWORD`, `SEED_USER_PASSWORD` and the phpMyAdmin basic-auth password when they are still placeholders
4. Writes `.env.runtime` (the non-secret keys of `.env`, mode 600, git-ignored) and creates the Podman secrets from the password keys (see [Secrets](../docs/operations.md#secrets))
5. Renders the Quadlet units from `quadlet/` into temp files and copies only those that changed to `~/.config/containers/systemd/`. phpMyAdmin is included only with `--enable-phpmyadmin` or `ENABLE_PHPMYADMIN=true` (then the commented `PublishPort=127.0.0.1:1102:1102` in the pod unit is enabled); `--disable-phpmyadmin` stops it and removes its unit
6. Runs `systemctl --user daemon-reload`, then `build.sh --if-changed` (backend, migrate and frontend images; an image already built from the same files is kept)
7. Renders the `Caddyfile` (request size limit, phpMyAdmin site with its `basic_auth` hash), validates it with `caddy validate`, and writes it into the `api-manager-caddy-config` volume when it changed
8. Stops only the services whose unit, image, runtime env, secret or Caddyfile changed; the others keep running. The whole pod stops only when the pod unit changed, for example when phpMyAdmin is switched on or off. See [What install.sh restarts](../docs/operations.md#what-installsh-restarts)
9. Starts the pod and MariaDB and waits for MariaDB's own healthcheck (`healthcheck.sh`)
10. Sets the database accounts as root, with the root password read from the secret inside the MariaDB container: the app user gets `SELECT, INSERT, UPDATE, DELETE`, the migrator user all privileges on the app database. A changed `MARIADB_ROOT_PASSWORD` is applied with `ALTER USER` before the secret is replaced, and then only MariaDB restarts
11. Runs the Drizzle migrations in a one-shot container from the `migrate` image, as the migrator user
12. Runs the seed when `SEED_DATA` or `SEED_ACCESS_LOGS` is `true` (see [`seed.sh`](#seedsh))
13. Starts backend, frontend, edge (and phpMyAdmin when enabled)
14. Waits until each of them passes its own Quadlet healthcheck (`APP_WAIT_SECONDS`, default 180). If one does not, it prints that service's last log lines and exits non-zero, so a backend that crash-loops (for example on an invalid `ACCESS_WINDOW_TZ`) fails the install instead of passing silently

**Usage:**
```bash
scripts/install.sh
scripts/install.sh --enable-phpmyadmin     # publish phpMyAdmin on https://pma.localhost:1102
scripts/install.sh --disable-phpmyadmin    # stop and remove it again
```

**Options:** `--enable-linger`, `--no-linger`, `--enable-phpmyadmin`, `--disable-phpmyadmin`, `-h`/`--help`.

> A re-run with nothing changed restarts nothing, and the last lines say so (`Restarted to apply changes: nothing`). That holds for a job install (`JOB=<slug>`) as well, although it builds without the layer cache: `build.sh --if-changed` skips an image whose build context is unchanged.

[↑ Back to TOC](#table-of-contents)

---

### `build.sh`

Build or rebuild the images without restarting anything. `install.sh` and `rebuild.sh` call it.

**Usage:**
```bash
scripts/build.sh               # all images
scripts/build.sh --no-cache   # rebuild every layer and re-pull base images (picks up OS package fixes)
scripts/build.sh --if-changed # skip an image already built from the same files (install.sh uses this)
scripts/build.sh backend       # api-manager-backend:latest and api-manager-migrate:latest
scripts/build.sh frontend      # api-manager-frontend:latest only
```

Each image carries an `api-manager.context` label: a SHA-256 over the mode, path and content of every file in its build context (Containerfile included). The file list comes from git (tracked and untracked files, minus deleted ones), filtered by the context's `.containerignore` instead of `.gitignore`, so a file git ignores but the build copies still counts. `--if-changed` compares the label with the files on disk and skips the build when they match. Outside a git checkout, or when listing or hashing the files fails, the label is empty and the image is always built.

Limitation: git reads the `.containerignore` patterns with gitignore rules, where a bare name (`dist`) matches in every folder, not only at the top of the context as in the build. A file that only that difference leaves out (say `src/dist/x.ts`) goes into the image but not into the fingerprint, so changing only that file does not trigger a rebuild. Use `build.sh` without `--if-changed` then.

The backend `Containerfile` has two final targets: the default runtime image (production dependencies only, no `drizzle-kit`) and `migrate` (all dependencies plus the migrations, run once by `install.sh`).

[↑ Back to TOC](#table-of-contents)

---

### `start.sh`

Start all production services.

**What it does:** Starts the pod, MariaDB, backend, frontend, and Caddy. phpMyAdmin starts only when its unit is installed. Then it waits for their healthchecks like `install.sh` (`APP_WAIT_SECONDS`, default 180) and exits non-zero, with the last log lines, if a service stays unhealthy.

**Usage:**
```bash
scripts/start.sh
```

**Endpoints after start:**

| Service    | URL                          |
|------------|------------------------------|
| Admin UI + admin API (`/api`) | https://admin.localhost:1100 |
| Gateway (proxied APIs) | https://gw.localhost:1101 |
| phpMyAdmin | https://pma.localhost:1102 when enabled (Caddy basic auth: `PMA_AUTH_USER` / `PMA_AUTH_PASSWORD` in `.env`) |
| API Docs   | https://admin.localhost:1100/api/docs when `DOCS_ENABLED=true` |

**No options or arguments.**

[↑ Back to TOC](#table-of-contents)

---

### `stop.sh`

Stop all services (pod and individual containers).

**Usage:**
```bash
scripts/stop.sh
```

**No options or arguments.**

[↑ Back to TOC](#table-of-contents)

---

### `restart.sh`

Without arguments, runs `stop.sh`, then `start.sh`. With service names, restarts only those services and waits for their healthchecks; the other containers keep running (see [Service dependencies](../docs/operations.md#service-dependencies)).

**Usage:**
```bash
scripts/restart.sh                     # the whole stack
scripts/restart.sh backend             # only the backend
scripts/restart.sh mariadb             # only MariaDB; returns once it is healthy again
scripts/restart.sh frontend edge       # several services
```

**Arguments:** any of `mariadb`, `backend`, `frontend`, `edge`, `phpmyadmin`; `-h`/`--help`.

[↑ Back to TOC](#table-of-contents)

---

### `rebuild.sh`

Rebuild container image(s) and restart the corresponding service(s). Use this after code changes in production. It does not run migrations; run `install.sh` when a change adds one.

**Usage:**
```bash
scripts/rebuild.sh               # rebuild backend and frontend (default)
scripts/rebuild.sh backend       # rebuild backend only
scripts/rebuild.sh frontend      # rebuild frontend only
```

| Argument   | Effect                                                        |
|------------|---------------------------------------------------------------|
| _(none)_   | Builds the backend, migrate and frontend images, restarts backend and frontend |
| `backend`  | Builds `api-manager-backend:latest` and `api-manager-migrate:latest`, restarts `api-manager-backend.service` |
| `frontend` | Builds `api-manager-frontend:latest`, restarts `api-manager-frontend.service` |

> Only the rebuilt service restarts; the others keep running. The pod unit is started first if it is not running (that brings up MariaDB only). Each rebuilt service is then checked with `wait_healthy`.

[↑ Back to TOC](#table-of-contents)

---

### `uninstall.sh`

Stops the install and removes everything it created to build and run. Without `JOB` it acts on the main install; with `JOB=<slug>` only on that job's suffixed set.

**Removed by default:**
1. Stops all services and clears failed units (`systemctl --user reset-failed`)
2. Removes the containers (including the one-shot migrate, seed, backup and scan containers and build containers from the repo images), the pod and its infra container
3. Removes the images the repo built (backend, migrate, frontend, dev) and their build layers (every layer carries the `app=api-manager[-<slug>]` label; unlabelled parents from older builds are removed too)
4. Removes the third-party base images (`oven/bun`, `mariadb`, `caddy`, `phpmyadmin`, `busybox`, `aquasec/trivy`, plus older tags) unless a container or another Quadlet unit still uses them; it says which ones it kept and why. The rootless `localhost/podman-pause` image, if present, is removed only when no pod is left
5. Removes the Podman secrets (`api-manager-db-root-pw`, `-db-app-pw`, `-db-migrate-pw`, `-bootstrap-pw`, `-pma-blowfish`), the Trivy cache volume and the state file `.env.runtime`. `.env` stays in the checkout: it is the source the secrets are made from. With `--purge`, it also deletes `e2e/.last-admin-password` (the e2e suite's admin password, which matches the deleted database); without `--purge` it keeps the file and says so
6. Checks for leftovers filtered to this install's exact names and exits non-zero if anything that should be gone remains. It also points out leftover build containers, an enabled linger, and untagged images without a repo label (for example stages of builds made before every layer was labelled), which it does not delete because they cannot be tied to this repo

**Kept by default:** named volumes (database, Caddy data, backups) and the Quadlet units in `~/.config/containers/systemd/`, unless the flags below are given. The script lists what it kept.

**Usage:**
```bash
scripts/uninstall.sh                                # keep volumes and units
scripts/uninstall.sh --purge                        # also delete volumes (type YES; anything else aborts)
scripts/uninstall.sh --remove-quadlets              # also remove Quadlet units + daemon-reload
scripts/uninstall.sh --purge --remove-quadlets      # leave nothing behind
JOB=<slug> PORT_OFFSET=<n> scripts/uninstall.sh --purge --remove-quadlets   # a job install, no prompt
```

| Flag | Effect |
|------|--------|
| `--purge` | Also delete the named volumes and their data, including every backup, and `e2e/.last-admin-password`. Without `JOB` you must type `YES` |
| `--remove-quadlets` | Also remove the install's Quadlet units and run `daemon-reload` |
| `-h`, `--help` | Show usage |

**Volumes deleted by `--purge`** (both bare and `systemd-` prefixed variants):

| Volume                   | Contents                   |
|--------------------------|----------------------------|
| `api-manager-db`         | MariaDB data directory     |
| `api-manager-caddy-config` | Rendered Caddyfile       |
| `api-manager-caddy-data` | Caddy internal CA and certificates |
| `api-manager-backups`    | Backups made by `backup.sh` |
| `api-manager-tls`, `api-manager-jwt`, `api-manager-dev` | Legacy volumes from older installs (no unit uses them now) |

> **Warning:** `--purge` is irreversible. The database, Caddy's CA and every backup in the backups volume are lost. Copy backups out first if you need them (for example `podman volume export systemd-api-manager-backups > backups.tar`).

[↑ Back to TOC](#table-of-contents)

---

## Operations scripts

### `backup.sh`

Backs up the database and Caddy's data into the named volume `systemd-api-manager-backups` (JOB-suffixed for job installs). File names carry a UTC time stamp `yyyy-MM-dd_HHmmss`:

| File | Made with |
|------|-----------|
| `db_<yyyy-MM-dd_HHmmss>.sql.gz` | `mariadb-dump --single-transaction --routines --triggers --events` run by `podman exec` in the MariaDB container (root password read from the secret inside it), gzipped in a `busybox` container |
| `caddy-data_<yyyy-MM-dd_HHmmss>.tar` | `podman volume export` of `api-manager-caddy-data` (internal CA and certificates) |

Files are written as `.part` and renamed only when the dump succeeded.

**Usage:**
```bash
scripts/backup.sh               # database + Caddy data
scripts/backup.sh --db-only     # database only
scripts/backup.sh --caddy-only  # Caddy data only
scripts/backup.sh --list        # list the backups in the volume
```

[↑ Back to TOC](#table-of-contents)

---

### `restore.sh`

Restores one backup file from the backups volume. It asks you to type `YES` unless `--yes` is given (required when not on a terminal).

- `db_*.sql.gz`: checks the dump is of `DB_DATABASE`, stops the app (backend, frontend, edge, phpMyAdmin; whichever were running), drops the database, pipes the dump into `mariadb` as root in the MariaDB container (it re-creates the database and its tables), then starts the stopped services again. Dropping first means tables from newer migrations do not survive next to an older dump; account rights on the database are kept.
- `caddy-data_*.tar`: stops the edge, empties `api-manager-caddy-data`, runs `podman volume import` into it, then starts again whatever was running.

**Usage:**
```bash
scripts/backup.sh --list
scripts/restore.sh db_2026-12-06_081500.sql.gz
scripts/restore.sh --yes caddy-data_2026-12-06_081500.tar
```

[↑ Back to TOC](#table-of-contents)

---

### `scan.sh`

Scans the images the repo builds (`localhost/api-manager-backend`, `-migrate`, `-frontend`, `-dev`, whichever exist) with Trivy, run as a container. Each image is saved with `podman save` into the Trivy cache volume (`api-manager-trivy-cache`) and scanned from that archive, so Trivy needs no access to the Podman socket. The vulnerability DB is downloaded once per run (30 minute timeout, mirror.gcr.io first, then GHCR; see `TRIVY_DB_REPOSITORIES`) and the images are then scanned offline. Afterwards the Trivy image and the cache volume are removed, unless `--keep`.

**Usage:**
```bash
scripts/scan.sh                          # HIGH and CRITICAL findings, then clean up
scripts/scan.sh --keep                   # keep the Trivy image and its vulnerability DB cache
scripts/scan.sh --fail                   # exit non-zero when findings exist (for CI-like use)
scripts/scan.sh --severity=MEDIUM,HIGH,CRITICAL
```

[↑ Back to TOC](#table-of-contents)

---

## Shared names and ports (common.sh)

`scripts/common.sh` is sourced by every script. It holds the pod, container, image, volume, secret and unit names, the pinned third-party images, and the published ports:

| Variable | Default | Use |
|----------|---------|-----|
| `PORT_RANGE` | `1100-1109` | Port range registered for this repo |
| `WEB_PORT` | `1100` | Admin UI + API via Caddy HTTPS (range start + 0) |
| `API_PORT` | `1101` | Gateway via Caddy HTTPS (range start + 1) |
| `PMA_PORT` | `1102` | phpMyAdmin via Caddy HTTPS, opt-in (range start + 2) |
| `SECRETS` | `api-manager-db-root-pw`, `-db-app-pw`, `-db-migrate-pw`, `-bootstrap-pw`, `-pma-blowfish` | Podman secrets made from `.env` (the phpMyAdmin key is generated) |
| `BUN_IMAGE`, `MARIADB_IMAGE`, `CADDY_IMAGE`, `PHPMYADMIN_IMAGE`, `BUSYBOX_IMAGE`, `TRIVY_IMAGE` | pinned tags | See [Image pinning](../docs/operations.md#image-pinning) |

The frontend, backend and MariaDB ports (pod-internal 3000, 3001/3002 and 3306) stay inside the pod and are never published.

**Parallel installs.** Set `JOB=<slug>` to suffix every name with `-<slug>`, and `PORT_OFFSET=<n>` to add `n` to every published port (base port + `PORT_OFFSET`). The suffix and offset are applied when the units and the Caddyfile are rendered; the repo files stay the source. Example:

```bash
JOB=test PORT_OFFSET=<n> scripts/install.sh --no-linger   # published ports = base port + n
JOB=test PORT_OFFSET=<n> scripts/uninstall.sh --purge --remove-quadlets
```

`install.sh` also points `CORS_ORIGIN` at the admin host on the published web port (`https://admin.localhost:<web port>`) when it is empty or a plain `https://localhost:<port>` / `https://admin.localhost:<port>` value. Custom hosts are left alone. Published ports bind to `127.0.0.1` only.

[↑ Back to TOC](#table-of-contents)

---

## Development scripts

### `dev.sh`

Build the dev container image and restart the dev unit. Run this after any source code change during local development.

**What it does:**
1. Copies `quadlet/api-manager-dev.container` to the systemd unit directory
2. Runs `systemctl --user daemon-reload`
3. Builds `api-manager-dev:latest` from `Containerfile.dev` (`oven/bun:1.4.5-alpine`, `bun install --frozen-lockfile`)
4. Restarts `api-manager-dev.service`
5. With `--ui`: also installs and starts `api-manager-dev-ui.service` (see below)

The dev container is isolated: it is not in the app pod (no MariaDB, no app ports), gets no `.env` and no secrets, and runs as the non-root `bun` user with all capabilities dropped, `NoNewPrivileges` and a 2 GiB memory limit. It sets `NODE_ENV=test` and `BOOTSTRAP_ADMIN=false` so the backend config loads without a password. It is for tests, type checks and tools.

**Usage:**
```bash
scripts/dev.sh            # dev container only
scripts/dev.sh --ui       # also run `next dev` in the app pod, replacing the production frontend
scripts/dev.sh --ui-stop  # stop the dev UI, start the production frontend again
```

**Options:**
- `--ui`: needs the stack installed and started (the pod must exist). Also copies `quadlet/api-manager-dev-ui.container` (`api-manager-dev-ui.service`, container `api-manager-dev-ui`) into the unit directory, and after the rebuild starts it. It joins the pod on port 3000 with `Conflicts=` the frontend unit, so the frontend stops. Caddy keeps routing `/api/*` to the backend and the rest to `next dev`, so the browser uses the usual admin URL with production's paths, cookies and CSRF `Origin`. `install.sh` never installs this unit; `stop.sh`, `uninstall.sh` and `logs.sh dev-ui` handle it. See [Dev UI](../docs/operations.md#dev-ui-next-dev).
- `--ui-stop`: stops the dev UI and starts the production frontend (no rebuild).

After the dev container is running, use `podman exec` to work inside it:

```bash
# Interactive shell
podman exec -it api-manager-dev sh

# Backend tests (unchanged command)
podman exec api-manager-dev sh -lc 'cd /workspace/backend && bun test'

# Frontend tests
podman exec api-manager-dev sh -lc 'cd /workspace/frontend && bun test'
```

[↑ Back to TOC](#table-of-contents)

---

### `logs.sh`

Stream live logs via `journalctl` for one or more services. Every container logs to journald (`LogDriver=journald`); Caddy writes JSON access logs.

**Usage:**
```bash
scripts/logs.sh                  # tail backend + frontend + mariadb (default)
scripts/logs.sh backend          # tail backend only
scripts/logs.sh frontend         # tail frontend only
scripts/logs.sh mariadb          # tail mariadb only
scripts/logs.sh edge             # tail Caddy (edge) only
scripts/logs.sh phpmyadmin       # tail phpMyAdmin only
scripts/logs.sh dev              # tail dev container only
scripts/logs.sh dev-ui           # tail the next dev UI
```

| Argument      | systemd unit                        |
|---------------|-------------------------------------|
| _(none)_      | backend + frontend + mariadb        |
| `backend`     | `api-manager-backend.service`       |
| `frontend`    | `api-manager-frontend.service`      |
| `mariadb`     | `api-manager-mariadb.service`       |
| `edge`        | `api-manager-edge.service`          |
| `phpmyadmin`  | `api-manager-phpmyadmin.service`    |
| `dev`         | `api-manager-dev.service`           |
| `dev-ui`      | `api-manager-dev-ui.service`        |

[↑ Back to TOC](#table-of-contents)

---

### `seed.sh`

Run the seed script in a one-shot container (`api-manager-seed`) from the backend image, in the pod. Reads `SEED_DATA` and `SEED_ACCESS_LOGS` from `.env` by default; both can be overridden inline. The container gets `ALLOW_SEED=true`, the DB password as a mounted secret, and the seed users' password (`SEED_USER_PASSWORD`) on stdin, so neither shows in `podman inspect`.

**Usage:**
```bash
scripts/seed.sh                              # uses SEED_DATA and SEED_ACCESS_LOGS from .env
SEED_DATA=true scripts/seed.sh               # force-enable data seed
SEED_ACCESS_LOGS=true scripts/seed.sh        # force-enable access-log seed
SEED_DATA=true SEED_ACCESS_LOGS=true scripts/seed.sh   # enable both
```

| Environment variable | Default (from `.env`) | Effect                                       |
|----------------------|-----------------------|----------------------------------------------|
| `SEED_DATA`          | `false`               | Seed sample API managers, users, and proxies |
| `SEED_ACCESS_LOGS`   | `false`               | Seed sample access-log entries               |

> MariaDB must be running and `install.sh` must have run (it makes `.env.runtime` and the secrets).

[↑ Back to TOC](#table-of-contents)

---

## Environment variables

Script-relevant variables from `.env` (full list in `.env.example`). Keys whose name contains `PASSWORD`, `SECRET`, `TOKEN`, ends in `_PW` or starts with `PMA_AUTH_` never reach a container's environment: they become Podman secrets or stay in `.env`.

| Variable                  | Default / placeholder                        | Used by           | Description                                                     |
|---------------------------|----------------------------------------------|-------------------|-----------------------------------------------------------------|
| `MARIADB_ROOT_PASSWORD`   | `change_me`                                  | install.sh        | MariaDB root password (secret `api-manager-db-root-pw`, MariaDB only) |
| `MARIADB_DATABASE`        | `api_manager`                                | install.sh        | Database name (aliased to `DB_DATABASE`)                        |
| `MARIADB_USER`            | `api_manager`                                | install.sh        | App database user, DML only (aliased to `DB_USER`)              |
| `MARIADB_PASSWORD`        | `change_me`                                  | install.sh        | App user password (aliased to `DB_PASSWORD`; secret `api-manager-db-app-pw`) |
| `DB_MIGRATE_USER`         | `api_manager_migrate`                        | install.sh        | Migrator user with DDL rights, used only by the migrate container |
| `DB_MIGRATE_PASSWORD`     | `change_me`                                  | install.sh        | Migrator password (secret `api-manager-db-migrate-pw`)          |
| `DB_WAIT_RETRIES`         | `60`                                         | install.sh        | Number of times to poll MariaDB (2 s apart) before giving up    |
| `BOOTSTRAP_ADMIN`         | `true`                                       | install.sh        | `false` (any case) disables the bootstrap admin and removes its secret |
| `BOOTSTRAP_ADMIN_PASSWORD`| `change_this_to_a_unique_strong_password`    | install.sh        | Initial admin password (secret `api-manager-bootstrap-pw`); generated if left as placeholder |
| `SEED_USER_PASSWORD`      | `change_this_for_seeded_users`               | install.sh, seed.sh | Password for seeded users, passed on stdin; generated if left as placeholder |
| `SEED_DATA`               | `false`                                      | install.sh, seed.sh | Seed sample data on install / seed run                        |
| `SEED_ACCESS_LOGS`        | `false`                                      | install.sh, seed.sh | Seed sample access-log entries                                |
| `CORS_ORIGIN`             | `https://admin.localhost:1100`               | install.sh        | Admin origin: CORS, CSRF `Origin` check, gateway login redirect |
| `ACCESS_WINDOW_TZ`        | `Africa/Johannesburg`                        | install.sh        | IANA time zone of access windows; written to `.env` when missing, passed on via `.env.runtime` |
| `PROXY_MAX_REQUEST_BYTES` | `10485760`                                   | install.sh        | Also the Caddy `request_body max_size` on the gateway host      |
| `ENABLE_PHPMYADMIN`       | `false`                                      | install.sh        | Publish phpMyAdmin (also set by `--enable-/--disable-phpmyadmin`) |
| `PMA_AUTH_USER`, `PMA_AUTH_PASSWORD` | `pma-admin`, `change_me`          | install.sh        | Caddy basic auth in front of phpMyAdmin; the password is generated if left as placeholder and its bcrypt hash cached in `PMA_AUTH_HASH` |

[↑ Back to TOC](#table-of-contents)

---

## Typical workflow

```bash
# 1. First-time setup
cp .env.example .env
# edit .env — set passwords, ports, etc.
scripts/install.sh

# 2. Daily start / stop
scripts/start.sh
scripts/stop.sh

# 3. After a code change (production rebuild)
scripts/rebuild.sh backend      # or frontend / omit for both
scripts/install.sh              # when the change adds a migration or touches units/.env

# 4. Tests
scripts/dev.sh                  # rebuild dev image
podman exec api-manager-dev sh -lc 'cd /workspace/backend && bun test'

# 5. Seed sample data
scripts/seed.sh

# 6. Backups and scans
scripts/backup.sh
scripts/restore.sh db_2026-12-06_081500.sql.gz
scripts/scan.sh

# 7. Watch logs
scripts/logs.sh                 # all services
scripts/logs.sh backend         # backend only

# 8. Full removal
scripts/stop.sh
scripts/uninstall.sh                              # keep volumes and units
scripts/uninstall.sh --purge --remove-quadlets    # delete everything, backups included
```

[↑ Back to TOC](#table-of-contents)

---

© 2026 UncleJS — Licensed under [AGPL-3.0-or-later](https://www.gnu.org/licenses/agpl-3.0.txt)
