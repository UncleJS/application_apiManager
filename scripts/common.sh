#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 UncleJS
# common.sh — shared names, ports and helpers for the API Manager scripts.
# Sourced by the other scripts; not meant to be run directly.
#
# Parallel installs: set JOB=<slug> to suffix every Podman/systemd name with
# "-<slug>", and PORT_OFFSET=<n> to add <n> to every published port, e.g.
#   JOB=test PORT_OFFSET=3000 scripts/install.sh
# Without JOB the names are unchanged; PORT_OFFSET defaults to 0.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR" || exit 1
QUADLET_DIR="$ROOT_DIR/quadlet"
SYSTEMD_DIR="$HOME/.config/containers/systemd"
ENV_FILE="$ROOT_DIR/.env"

JOB="${JOB:-}"
PORT_OFFSET="${PORT_OFFSET:-0}"
if [ -n "$JOB" ] && ! [[ "$JOB" =~ ^[a-z0-9]+(-[a-z0-9]+)*$ ]]; then
  printf 'JOB must be lowercase letters and digits, joined by single dashes: %s\n' "$JOB" >&2; exit 1
fi
if ! [[ "$PORT_OFFSET" =~ ^[0-9]{1,5}$ ]]; then
  printf 'PORT_OFFSET must be a non-negative integer: %s\n' "$PORT_OFFSET" >&2; exit 1
fi
PORT_OFFSET=$((10#$PORT_OFFSET))
SFX="${JOB:+-$JOB}"

# ── ports ─────────────────────────────────────────────────────────────────────
# Registered range for this repo (00_repoMan). Layout: start+0 admin host
# (https://admin.localhost: UI + /api), start+1 gateway host
# (https://gw.localhost: proxied APIs only), start+2 phpMyAdmin. Published on
# 127.0.0.1 only. Caddy listens on the same port inside the pod as on the host.
# Pod-internal: frontend 3000, backend admin API 3001, backend gateway 3002,
# MariaDB 3306 (never published).
PORT_RANGE=1100-1109
WEB_PORT_BASE=1100
API_PORT_BASE=1101
PMA_PORT_BASE=1102
WEB_PORT=$((WEB_PORT_BASE + PORT_OFFSET))
API_PORT=$((API_PORT_BASE + PORT_OFFSET))
PMA_PORT=$((PMA_PORT_BASE + PORT_OFFSET))
if [ "$PMA_PORT" -gt 65535 ]; then
  printf 'PORT_OFFSET %s pushes ports past 65535\n' "$PORT_OFFSET" >&2; exit 1
fi
FRONTEND_INTERNAL_PORT=3000
BACKEND_INTERNAL_PORT=3001
GATEWAY_INTERNAL_PORT=3002
ADMIN_HOST=admin.localhost
GATEWAY_HOST=gw.localhost

# ── names ─────────────────────────────────────────────────────────────────────
# Base names as they appear in quadlet/, the Caddyfile and the image tags; each
# gets $SFX. render_file replaces the longest names first, so a name that starts
# with another (api-manager-db-app-pw vs api-manager-db) is suffixed once, whole.
BASE_NAMES=(
  api-manager-pod
  api-manager-mariadb
  api-manager-backend
  api-manager-migrate
  api-manager-frontend
  api-manager-edge
  api-manager-phpmyadmin
  api-manager-dev
  api-manager-dev-ui
  api-manager-db
  api-manager-backups
  api-manager-caddy-config
  api-manager-caddy-data
  api-manager-db-root-pw
  api-manager-db-app-pw
  api-manager-db-migrate-pw
  api-manager-bootstrap-pw
  api-manager-pma-blowfish
)
POD_NAME="api-manager-pod$SFX"
POD_SERVICE="api-manager-pod$SFX-pod.service"
CTR_MARIADB="api-manager-mariadb$SFX"
CTR_BACKEND="api-manager-backend$SFX"
CTR_FRONTEND="api-manager-frontend$SFX"
CTR_EDGE="api-manager-edge$SFX"
CTR_PHPMYADMIN="api-manager-phpmyadmin$SFX"
CTR_DEV="api-manager-dev$SFX"
CTR_DEV_UI="api-manager-dev-ui$SFX"
# One-shot containers the scripts run (podman run --rm, named so a leftover
# from an interrupted run is found and removed).
CTR_MIGRATE="api-manager-migrate$SFX"
CTR_SEED="api-manager-seed$SFX"
CTR_BACKUP="api-manager-backup$SFX"
CTR_SCAN="api-manager-scan$SFX"
IMAGE_BACKEND="localhost/api-manager-backend$SFX:latest"
IMAGE_MIGRATE="localhost/api-manager-migrate$SFX:latest"
IMAGE_FRONTEND="localhost/api-manager-frontend$SFX:latest"
IMAGE_DEV="localhost/api-manager-dev$SFX:latest"
# Volumes as named in quadlet/ (Quadlet creates them as systemd-<name>).
VOLUMES=(
  "api-manager-db$SFX"
  "api-manager-caddy-config$SFX"
  "api-manager-caddy-data$SFX"
  "api-manager-backups$SFX"
)
# Volumes older installs created that no unit uses any more; uninstall.sh
# --purge still removes them.
LEGACY_VOLUMES=(
  "api-manager-tls$SFX"
  "api-manager-jwt$SFX"
  "api-manager-dev$SFX"
)
DB_VOLUME="systemd-api-manager-db$SFX"
CADDY_CONFIG_VOLUME="systemd-api-manager-caddy-config$SFX"
CADDY_DATA_VOLUME="systemd-api-manager-caddy-data$SFX"
BACKUP_VOLUME="systemd-api-manager-backups$SFX"
# Trivy vulnerability DB cache (scripts/scan.sh); removed unless scan.sh --keep.
TRIVY_CACHE_VOLUME="api-manager-trivy-cache$SFX"
# Label put on every image (and build layer) the repo builds.
IMAGE_LABEL="app=api-manager$SFX"
# Third-party images, pinned (see "Image pinning" in docs/operations.md). Keep
# these in step with the FROM lines and the Image= lines in quadlet/.
BUN_IMAGE=docker.io/oven/bun:1.4.5-alpine
MARIADB_IMAGE=docker.io/library/mariadb:11.8.10
CADDY_IMAGE=docker.io/library/caddy:2.11.9
PHPMYADMIN_IMAGE=docker.io/library/phpmyadmin:5.2.3
BUSYBOX_IMAGE=docker.io/library/busybox:1.37
TRIVY_IMAGE=docker.io/aquasec/trivy:0.77.0
# Where scan.sh fetches the vulnerability DB from, tried in order.
TRIVY_DB_REPOSITORIES="mirror.gcr.io/aquasec/trivy-db:2,ghcr.io/aquasecurity/trivy-db:2"
BASE_IMAGES=(
  "$BUN_IMAGE"
  "$MARIADB_IMAGE"
  "$CADDY_IMAGE"
  "$PHPMYADMIN_IMAGE"
  "$BUSYBOX_IMAGE"
  "$TRIVY_IMAGE"
  # Tags older installs pulled; removed by uninstall.sh when unused.
  docker.io/oven/bun:1-alpine
  docker.io/oven/bun:1.2.15
  docker.io/library/mariadb:11.4
  docker.io/library/mariadb:11.8
  docker.io/library/caddy:2.11
  docker.io/library/phpmyadmin:5.2
  docker.io/library/caddy:2.9
  docker.io/library/busybox:latest
)

# The repo creates no Podman networks (the pod uses the default network).
NETWORKS=()
# Podman secrets, created by install.sh from the repo-local .env (the source of
# truth). The root password goes to MariaDB only; the backend gets the app
# password (and the bootstrap password while BOOTSTRAP_ADMIN is on); the
# migrator password goes only to the one-shot migrate container.
SECRET_DB_ROOT="api-manager-db-root-pw$SFX"
SECRET_DB_APP="api-manager-db-app-pw$SFX"
SECRET_DB_MIGRATE="api-manager-db-migrate-pw$SFX"
SECRET_BOOTSTRAP="api-manager-bootstrap-pw$SFX"
# phpMyAdmin's cookie-encryption key, as the PHP file its config requires.
SECRET_PMA_BLOWFISH="api-manager-pma-blowfish$SFX"
SECRETS=("$SECRET_DB_ROOT" "$SECRET_DB_APP" "$SECRET_DB_MIGRATE" "$SECRET_BOOTSTRAP" "$SECRET_PMA_BLOWFISH")
# Non-secret settings for the units' EnvironmentFile=: .env minus every
# password key (see env_write_runtime). Derived; rewritten by install.sh.
RUNTIME_ENV_FILE="$ROOT_DIR/.env.runtime"
# Default IANA zone for access windows (ACCESS_WINDOW_TZ); same as the backend's.
DEFAULT_ACCESS_WINDOW_TZ="Africa/Johannesburg"
# Every container this install's units and scripts name (incl. the pod infra).
all_containers() {
  printf '%s\n' "$CTR_EDGE" "$CTR_FRONTEND" "$CTR_BACKEND" "$CTR_PHPMYADMIN" "$CTR_MARIADB" "$CTR_DEV" "$CTR_DEV_UI" \
    "$CTR_MIGRATE" "$CTR_SEED" "$CTR_BACKUP" "$CTR_SCAN" "$POD_NAME-infra"
}

# ── helpers ───────────────────────────────────────────────────────────────────
green()  { printf '\033[0;32m%s\033[0m\n' "$*"; }
yellow() { printf '\033[0;33m%s\033[0m\n' "$*"; }
red()    { printf '\033[0;31m%s\033[0m\n' "$*"; }
step()   { printf '\n\033[1;36m▶ %s\033[0m\n' "$*"; }

# Rewrite a copied unit/config file in place for this install: job suffix on
# every name, offset ports, and the repo-local env file paths.
render_file() {
  local file="$1" name expr=() i=0
  if [ -n "$SFX" ]; then
    # Longest names first, each through a placeholder, so a shorter name that
    # is a prefix of a longer one (api-manager-db) never matches inside it.
    local sorted=()
    mapfile -t sorted < <(printf '%s\n' "${BASE_NAMES[@]}" | awk '{ print length, $0 }' | sort -rn | cut -d' ' -f2-)
    for name in "${sorted[@]}"; do
      expr+=(-e "s/\\b${name}\\b/@@N${i}@@/g"); i=$((i + 1))
    done
    i=0
    for name in "${sorted[@]}"; do
      expr+=(-e "s/@@N${i}@@/${name}${SFX}/g"); i=$((i + 1))
    done
  fi
  # Ports go through placeholders first so a shifted port is never matched
  # again by the next rule (e.g. PORT_OFFSET=1 would turn 1100 into 1101).
  local base port tag
  expr+=(-e "s|__REPO_ENV__|$ENV_FILE|g" -e "s|__RUNTIME_ENV__|$RUNTIME_ENV_FILE|g")
  for tag in WEB API PMA; do
    base="${tag}_PORT_BASE"; base="${!base}"
    expr+=(
      -e "s/^(#?)PublishPort=(127\\.0\\.0\\.1:)?${base}:${base}\$/\\1PublishPort=\\2@@${tag}@@:@@${tag}@@/"
      -e "s/localhost:${base}\\b/localhost:@@${tag}@@/g"
    )
  done
  for tag in WEB API PMA; do
    port="${tag}_PORT"; port="${!port}"
    expr+=(-e "s/@@${tag}@@/${port}/g")
  done
  sed -i -E "${expr[@]}" "$file"
}

# Destination path in $SYSTEMD_DIR for a unit from quadlet/ (suffixed name).
unit_dest() {
  local base
  base="$(basename "$1")"
  printf '%s/%s%s.%s\n' "$SYSTEMD_DIR" "${base%.*}" "$SFX" "${base##*.}"
}

svc() { printf 'api-manager-%s%s.service\n' "$1" "$SFX"; }

# Every systemd service this install's units generate (exact names).
all_services() {
  local s v
  for s in edge frontend backend phpmyadmin mariadb dev dev-ui; do svc "$s"; done
  printf '%s\n' "$POD_SERVICE"
  for v in "${VOLUMES[@]}"; do printf '%s-volume.service\n' "$v"; done
}

# ── .env editing (pure bash; no host interpreters) ────────────────────────────
# env_load reads a KEY=value file into memory, keeping comments, blank lines and
# order. env_get/env_set work on the loaded copy; env_save writes it back with
# mode 600. A key that appears twice resolves to its last line, as before.
declare -a _ENV_KEY=() _ENV_VAL=()
declare -A _ENV_POS=()

env_load() {
  local line key trimmed
  _ENV_KEY=(); _ENV_VAL=(); _ENV_POS=()
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"   # tolerate CRLF line endings
    trimmed="${line#"${line%%[![:space:]]*}"}"
    key="${line%%=*}"
    if [ -z "$line" ] || [ "${trimmed:0:1}" = "#" ] || [[ "$line" != *=* ]] || [ -z "$key" ]; then
      _ENV_KEY+=(""); _ENV_VAL+=("$line")
    else
      _ENV_POS["$key"]=${#_ENV_KEY[@]}
      _ENV_KEY+=("$key"); _ENV_VAL+=("${line#*=}")
    fi
  done < "$1"
}

env_get() {
  local pos="${_ENV_POS[$1]-}"
  if [ -n "$pos" ]; then printf '%s' "${_ENV_VAL[$pos]}"; fi
}

env_set() {
  local pos="${_ENV_POS[$1]-}"
  if [ -n "$pos" ]; then
    _ENV_VAL[pos]="$2"
  else
    _ENV_POS["$1"]=${#_ENV_KEY[@]}
    _ENV_KEY+=("$1"); _ENV_VAL+=("$2")
  fi
}

# Copy src into dst when dst is empty and src is set.
env_alias() {
  if [ -z "$(env_get "$1")" ] && [ -n "$(env_get "$2")" ]; then env_set "$1" "$(env_get "$2")"; fi
}

# True when the value of $1 is one of the remaining arguments.
env_in() {
  local value="$1" v; shift
  for v in "$@"; do [ "$value" = "$v" ] && return 0; done
  return 1
}

env_save() {
  local file="$1" tmp i
  tmp="$(mktemp "${file}.XXXXXX")"
  chmod 600 "$tmp"
  for i in "${!_ENV_KEY[@]}"; do
    if [ -z "${_ENV_KEY[$i]}" ]; then
      printf '%s\n' "${_ENV_VAL[$i]}"
    else
      printf '%s=%s\n' "${_ENV_KEY[$i]}" "${_ENV_VAL[$i]}"
    fi
  done > "$tmp" || { rm -f "$tmp"; return 1; }
  mv -f "$tmp" "$file"
}

# Random alphanumeric string of length $1 from /dev/urandom.
random_secret() {
  local len="$1" out="" chunk
  while [ "${#out}" -lt "$len" ]; do
    chunk="$(LC_ALL=C tr -dc 'A-Za-z0-9' < <(head -c 512 /dev/urandom))"
    if [ -z "$chunk" ]; then printf 'random_secret: no random data from /dev/urandom\n' >&2; return 1; fi
    out+="$chunk"
  done
  printf '%s' "${out:0:len}"
}

# Normalisation used by install.sh: fill DB_* from their MARIADB_*
# aliases, and replace a placeholder bootstrap admin password with a generated
# one. Works on the loaded copy (env_load).
env_normalize_base() {
  env_alias DB_DATABASE MARIADB_DATABASE
  env_alias DB_USER MARIADB_USER
  env_alias DB_PASSWORD MARIADB_PASSWORD
  local bootstrap
  bootstrap="$(env_get BOOTSTRAP_ADMIN)"
  if [ "${bootstrap,,}" != "false" ] \
     && env_in "$(env_get BOOTSTRAP_ADMIN_PASSWORD)" "" change_me '010203!@' change_this_to_a_unique_strong_password; then
    local pw; pw="$(random_secret 32)"
    env_set BOOTSTRAP_ADMIN_PASSWORD "$pw"
  fi
  # CORS_ORIGIN is the admin origin (UI + /api); the backend's CSRF check
  # rejects any other Origin. Keep it on the admin host and the web port this
  # install publishes. Only empty values and plain local values
  # (http(s)://[admin.]localhost:<port>) are rewritten; custom hosts are kept.
  # NEXT_PUBLIC_API_URL is no longer read: the UI always calls same-origin /api.
  local origin
  origin="$(env_get CORS_ORIGIN)"
  if [ -z "$origin" ] || [[ "$origin" =~ ^https?://(admin\.)?localhost:[0-9]+/?$ ]]; then
    env_set CORS_ORIGIN "https://$ADMIN_HOST:$WEB_PORT"
  fi
  # IANA zone access windows are evaluated in. An .env from before this key
  # gets the default written out, so .env.runtime always carries it. The
  # backend validates the name at startup and refuses to start on a bad one.
  if [ -z "$(env_get ACCESS_WINDOW_TZ)" ]; then
    env_set ACCESS_WINDOW_TZ "$DEFAULT_ACCESS_WINDOW_TZ"
  fi
}

# ── secrets and the runtime env file ──────────────────────────────────────────
# Keys never written to $RUNTIME_ENV_FILE: anything that names a password,
# secret, token or the phpMyAdmin basic_auth hash. Those reach containers only
# as Podman secrets (or not at all).
SECRET_KEY_RE='(PASSWORD|_PW$|SECRET|TOKEN|PMA_AUTH_)'
# Settings that match SECRET_KEY_RE by name only (they hold no secret) and must
# reach the backend through $RUNTIME_ENV_FILE.
NON_SECRET_KEY_RE='^(GATEWAY_ACCEPT_SESSION_TOKENS|GATEWAY_TOKEN_MAX_TTL_DAYS|GATEWAY_TOKEN_RETENTION_DAYS)$'

# Write the non-secret keys of the loaded .env (env_load) to $1 (mode 600).
# Returns 0 when the file content changed, 1 when it was already up to date.
env_write_runtime() {
  local file="$1" tmp i key
  tmp="$(mktemp "${file}.XXXXXX")"
  chmod 600 "$tmp"
  {
    printf '# Generated by scripts/install.sh from .env (password keys removed). Do not edit.\n'
    for i in "${!_ENV_KEY[@]}"; do
      key="${_ENV_KEY[$i]}"
      [ -n "$key" ] || continue
      if [[ "$key" =~ $SECRET_KEY_RE ]] && ! [[ "$key" =~ $NON_SECRET_KEY_RE ]]; then continue; fi
      # Skip a key that appears again later (the last line wins, as in env_get).
      [ "${_ENV_POS[$key]}" = "$i" ] || continue
      printf '%s=%s\n' "$key" "${_ENV_VAL[$i]}"
    done
  } > "$tmp"
  if [ -f "$file" ] && cmp -s "$tmp" "$file"; then rm -f "$tmp"; return 1; fi
  mv -f "$tmp" "$file"
}

# Create or update Podman secret $1 with value $2 (passed on stdin, never in
# argv). Returns 0 when it was created or changed, 1 when already up to date.
secret_put() {
  local name="$1" value="$2" current
  if podman secret exists "$name"; then
    current="$(podman secret inspect --showsecret --format '{{.SecretData}}' "$name" 2>/dev/null || true)"
    if [ "$current" = "$value" ]; then return 1; fi
  fi
  printf '%s' "$value" | podman secret create --replace "$name" - >/dev/null
}

secret_drop() {
  if podman secret exists "$1"; then podman secret rm "$1" >/dev/null; fi
}

# True when container $1 exists and mounts a secret whose current ID differs
# from the one it was created with (replaced or removed since). Podman copies a
# secret into the container at creation, so such a container still has the old
# value until it is re-created. Secrets named in $2... are not checked.
container_secrets_stale() {
  local ctr="$1" name id current skip
  shift
  podman container exists "$ctr" || return 1
  while read -r name id; do
    [ -n "$name" ] || continue
    for skip in "$@"; do [ "$name" = "$skip" ] && continue 2; done
    current="$(podman secret inspect --format '{{.ID}}' "$name" 2>/dev/null || true)"
    if [ "$current" != "$id" ]; then return 0; fi
  done < <(podman container inspect --format '{{range .Config.Secrets}}{{.Name}} {{.ID}}{{"\n"}}{{end}}' "$ctr")
  return 1
}

# Run the mariadb client as root inside the MariaDB container, SQL on stdin.
# The root password is read from the mounted secret inside the container, so
# it never appears in a host process's argv or environment.
db_root_sql() {
  podman exec -i "$CTR_MARIADB" sh -c 'MYSQL_PWD="$(cat /run/secrets/db-root-pw)" exec mariadb -uroot --batch --skip-column-names "$@"' sh "$@"
}

# True when MariaDB in the pod answers the image's own healthcheck.
db_healthy() {
  podman exec "$CTR_MARIADB" healthcheck.sh --connect --innodb_initialized >/dev/null 2>&1
}

# Wait until each named container passes its own healthcheck (HealthCmd in its
# Quadlet unit). Fails after APP_WAIT_SECONDS (default 180), printing the last
# log lines of each container that is not healthy, so a crash-looping service
# (e.g. a bad ACCESS_WINDOW_TZ) makes install/start exit non-zero.
wait_healthy() {
  local timeout="${APP_WAIT_SECONDS:-180}" start pending ctr
  start=$(date +%s)
  pending=("$@")
  while [ "${#pending[@]}" -gt 0 ]; do
    local left=()
    for ctr in "${pending[@]}"; do
      podman healthcheck run "$ctr" >/dev/null 2>&1 || left+=("$ctr")
    done
    pending=("${left[@]+"${left[@]}"}")
    [ "${#pending[@]}" -eq 0 ] && break
    if [ $(( $(date +%s) - start )) -ge "$timeout" ]; then
      printf '\r\033[K'
      red "ERROR: not healthy after ${timeout}s: ${pending[*]}"
      for ctr in "${pending[@]}"; do
        yellow "  last log lines of $ctr:"
        if podman container exists "$ctr"; then
          podman logs --tail 20 "$ctr" 2>&1 | sed "s/^/    /" || true
        else
          # Crash-looping: the container is gone between restarts; use the unit journal.
          journalctl --user -u "$ctr.service" -n 80 --no-pager -o cat 2>&1 \
            | grep -vE "^(container|pod|image) [a-z]+ [0-9a-f]{12,}|^[[:space:]]*$" | tail -n 20 | sed "s/^/    /" || true
        fi
      done
      return 1
    fi
    printf '  waiting for: %s\r' "${pending[*]}"
    sleep 3
  done
  printf '\r\033[K'
  green "  healthy: $*"
}

# Run the seed script in a one-shot backend container in the pod. Seed users'
# password goes in on stdin (never argv, env file or podman inspect); DB and
# bootstrap passwords come from the mounted secrets, as in the backend unit.
# $1 = SEED_DATA, $2 = SEED_ACCESS_LOGS, $3 = seed users' password.
seed_run() {
  local seed_data="$1" seed_access="$2" seed_pw="$3" secret_args=()
  secret_args=(--secret "$SECRET_DB_APP,type=mount,target=db-app-pw,uid=10001,gid=10001,mode=0400"
               --env DB_PASSWORD_FILE=/run/secrets/db-app-pw)
  if podman secret exists "$SECRET_BOOTSTRAP"; then
    secret_args+=(--secret "$SECRET_BOOTSTRAP,type=mount,target=bootstrap-pw,uid=10001,gid=10001,mode=0400"
                  --env BOOTSTRAP_ADMIN_PASSWORD_FILE=/run/secrets/bootstrap-pw)
  fi
  podman rm -f "$CTR_SEED" >/dev/null 2>&1 || true
  printf '%s\n' "$seed_pw" | podman run --rm -i \
    --name "$CTR_SEED" \
    --pod "$POD_NAME" \
    --cap-drop=ALL --security-opt=no-new-privileges \
    --read-only --tmpfs /tmp:rw,nosuid,nodev,size=64m \
    --env-file "$RUNTIME_ENV_FILE" \
    --env DB_HOST=127.0.0.1 --env DB_PORT=3306 \
    "${secret_args[@]}" \
    --env SEED_DATA="$seed_data" \
    --env SEED_ACCESS_LOGS="$seed_access" \
    --env ALLOW_SEED=true \
    "$IMAGE_BACKEND" \
    sh -c 'IFS= read -r SEED_USER_PASSWORD; export SEED_USER_PASSWORD; exec bun run seed'
}
