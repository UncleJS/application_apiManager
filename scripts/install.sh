#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 UncleJS
# install.sh — install (or re-apply) API Manager.
# Normalises the repo-local .env, creates the Podman secrets from it, writes the
# non-secret runtime env file, renders the Quadlet units, builds the images,
# writes the Caddyfile into its volume, starts the pod, sets the database
# accounts and grants, runs migrations (and the optional seed), and starts the
# app. Safe to re-run: changed units, images, secrets, settings or Caddyfile
# restart exactly the services they affect.
set -euo pipefail

# shellcheck source=scripts/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"
CADDYFILE="$ROOT_DIR/infra/caddy/Caddyfile"
CADDYFILE_PMA="$ROOT_DIR/infra/caddy/Caddyfile.phpmyadmin"

# ── argument parsing ──────────────────────────────────────────────────────────
# Linger keeps user services running after logout / across reboots. It changes
# host user state, so it is opt-in rather than silently enabled.
LINGER_MODE="ask"   # ask | yes | no
PMA_FLAG=""         # "" (use .env) | true | false
for arg in "$@"; do
  case "$arg" in
    --enable-linger) LINGER_MODE="yes" ;;
    --no-linger)     LINGER_MODE="no" ;;
    --enable-phpmyadmin)  PMA_FLAG="true" ;;
    --disable-phpmyadmin) PMA_FLAG="false" ;;
    -h|--help)
      printf 'Usage: %s [--enable-linger|--no-linger] [--enable-phpmyadmin|--disable-phpmyadmin]\n' "$(basename "$0")"
      printf '  --enable-linger       Enable systemd linger (boot persistence) without prompting\n'
      printf '  --no-linger           Skip enabling linger\n'
      printf '  --enable-phpmyadmin   Publish phpMyAdmin on https://pma.localhost:%s (behind basic auth);\n' "$PMA_PORT"
      printf '                        saved as ENABLE_PHPMYADMIN=true in .env\n'
      printf '  --disable-phpmyadmin  Stop and remove phpMyAdmin; saved as ENABLE_PHPMYADMIN=false\n'
      printf 'Re-running applies changes: services whose unit, image, settings, secrets or\n'
      printf 'Caddyfile changed are restarted.\n'
      printf 'Env: JOB=<slug> suffixes every name with -<slug>; PORT_OFFSET=<n> adds n to every published port.\n'
      exit 0 ;;
    *) red "Unknown argument: $arg"; exit 1 ;;
  esac
done

DB_PLACEHOLDERS=("" change_me api_manager_password root_password '010203!@')

# Normalise the repo-local .env in place: aliases, generated secrets for
# placeholder passwords, and local URLs that match the published ports.
normalize_env_file() {
  local file="$1" root_new=false pass_new=false seed pw
  env_load "$file"
  env_normalize_base
  env_alias MARIADB_DATABASE DB_DATABASE
  env_alias MARIADB_USER DB_USER
  if [ -z "$(env_get DB_DATABASE)" ]; then env_set DB_DATABASE api_manager; env_set MARIADB_DATABASE api_manager; fi
  if [ -z "$(env_get DB_USER)" ]; then env_set DB_USER api_manager; env_set MARIADB_USER api_manager; fi
  if [ -z "$(env_get DB_MIGRATE_USER)" ]; then env_set DB_MIGRATE_USER "$(env_get DB_USER)_migrate"; fi

  if env_in "$(env_get MARIADB_ROOT_PASSWORD)" "${DB_PLACEHOLDERS[@]}"; then
    pw="$(random_secret 32)"; env_set MARIADB_ROOT_PASSWORD "$pw"; root_new=true
  fi
  if env_in "$(env_get MARIADB_PASSWORD)" "${DB_PLACEHOLDERS[@]}"; then
    pw="$(random_secret 32)"; env_set MARIADB_PASSWORD "$pw"; pass_new=true
  fi
  if [ "$pass_new" = true ] || env_in "$(env_get DB_PASSWORD)" "${DB_PLACEHOLDERS[@]}"; then
    env_set DB_PASSWORD "$(env_get MARIADB_PASSWORD)"
  fi
  if [ "$root_new" = true ] || env_in "$(env_get DB_ROOT_PASSWORD)" "${DB_PLACEHOLDERS[@]}"; then
    env_set DB_ROOT_PASSWORD "$(env_get MARIADB_ROOT_PASSWORD)"
  fi
  if env_in "$(env_get DB_MIGRATE_PASSWORD)" "${DB_PLACEHOLDERS[@]}"; then
    env_set DB_MIGRATE_PASSWORD "$(random_secret 32)"
  fi

  seed="$(env_get SEED_DATA)"
  if [ "${seed,,}" = "true" ] \
     && env_in "$(env_get SEED_USER_PASSWORD)" "" change_this_for_seeded_users change_me '010203!@'; then
    pw="$(random_secret 24)"; env_set SEED_USER_PASSWORD "$pw"
  fi

  if [ -n "$PMA_FLAG" ]; then env_set ENABLE_PHPMYADMIN "$PMA_FLAG"; fi
  if [ "$(env_get ENABLE_PHPMYADMIN | tr '[:upper:]' '[:lower:]')" = "true" ]; then
    if [ -z "$(env_get PMA_AUTH_USER)" ]; then env_set PMA_AUTH_USER pma-admin; fi
    if env_in "$(env_get PMA_AUTH_PASSWORD)" "" change_me; then env_set PMA_AUTH_PASSWORD "$(random_secret 32)"; fi
  fi
  # CORS_ORIGIN is rewritten in env_normalize_base (common.sh).
  env_save "$file"
}

# ── pre-flight ────────────────────────────────────────────────────────────────
if [ ! -f "$ENV_FILE" ]; then
  red "ERROR: .env not found. Copy .env.example to .env and fill in values."
  exit 1
fi
if ! command -v podman >/dev/null 2>&1; then
  red "ERROR: podman not found."
  exit 1
fi
if [ "$(podman info --format '{{.Host.Security.Rootless}}' 2>/dev/null)" != "true" ]; then
  red "ERROR: podman is not running rootless. Run this as your normal user, never with sudo."
  exit 1
fi
if ! systemctl --user show-environment >/dev/null 2>&1; then
  red "ERROR: no systemd user session (is XDG_RUNTIME_DIR set?)."
  exit 1
fi

# A job install renders its own units, but the repo-local .env (and the runtime
# env file made from it) belongs to one install per checkout.
if [ -n "$JOB" ] && grep -qsE "EnvironmentFile=($ENV_FILE|$RUNTIME_ENV_FILE)\$" \
     "$SYSTEMD_DIR/api-manager-backend.container"; then
  red "ERROR: $ENV_FILE is used by the main install. Run JOB=$JOB from a separate worktree."
  exit 1
fi

# ── linger ────────────────────────────────────────────────────────────────────
if [ "$LINGER_MODE" = "ask" ]; then
  if [ -t 0 ]; then
    read -rp "Enable systemd linger for $USER (keeps services running across reboots/logout)? [y/N] " _ans
    case "$_ans" in [yY]|[yY][eE][sS]) LINGER_MODE="yes" ;; *) LINGER_MODE="no" ;; esac
  else
    LINGER_MODE="no"   # non-interactive default: do not change host user state silently
  fi
fi
if [ "$LINGER_MODE" = "yes" ]; then
  step "Enabling linger for $USER (boot persistence)"
  loginctl enable-linger "$USER"
else
  yellow "Skipping linger. Services will not auto-start on boot. Re-run with --enable-linger to enable, or: loginctl enable-linger $USER"
fi

# Services to restart because something they use changed (filled in below).
declare -A RESTART=()
POD_CHANGED=false
ROOT_RESTARTED=false
RESTARTED=()   # what this run restarted or stopped, for the summary at the end
mark() { local s; for s in "$@"; do RESTART["$s"]=1; done; }

# ── .env, runtime env file, secrets ───────────────────────────────────────────
step "Normalising .env and writing the runtime env file"
mkdir -p "$SYSTEMD_DIR"
normalize_env_file "$ENV_FILE"
chmod 600 "$ENV_FILE"

reject_placeholder() {
  if env_in "$(env_get "$1")" "${DB_PLACEHOLDERS[@]}"; then
    red "ERROR: $1 is still a placeholder. Set a unique password in .env."
    exit 1
  fi
}
reject_placeholder MARIADB_ROOT_PASSWORD
reject_placeholder DB_PASSWORD
reject_placeholder DB_MIGRATE_PASSWORD
for key in DB_DATABASE DB_USER DB_MIGRATE_USER; do
  if ! [[ "$(env_get "$key")" =~ ^[A-Za-z0-9_]{1,64}$ ]]; then
    red "ERROR: $key must be 1-64 letters, digits or underscores."
    exit 1
  fi
done
if [ "$(env_get DB_USER)" = "$(env_get DB_MIGRATE_USER)" ]; then
  red "ERROR: DB_MIGRATE_USER must differ from DB_USER."
  exit 1
fi
if [ "$(env_get MARIADB_USER)" != "$(env_get DB_USER)" ] || [ "$(env_get MARIADB_DATABASE)" != "$(env_get DB_DATABASE)" ]; then
  red "ERROR: MARIADB_USER/MARIADB_DATABASE must match DB_USER/DB_DATABASE in .env."
  exit 1
fi
if [ "$(env_get MARIADB_PASSWORD)" != "$(env_get DB_PASSWORD)" ]; then
  red "ERROR: MARIADB_PASSWORD and DB_PASSWORD differ in .env; set both to the same value."
  exit 1
fi

DB_NAME="$(env_get DB_DATABASE)"
DB_APP_USER="$(env_get DB_USER)"
DB_MIGRATE_USER="$(env_get DB_MIGRATE_USER)"
ENABLE_PHPMYADMIN=false
if [ "$(env_get ENABLE_PHPMYADMIN | tr '[:upper:]' '[:lower:]')" = "true" ]; then ENABLE_PHPMYADMIN=true; fi
BOOTSTRAP_ON=true
if [ "$(env_get BOOTSTRAP_ADMIN | tr '[:upper:]' '[:lower:]')" = "false" ]; then BOOTSTRAP_ON=false; fi

if env_write_runtime "$RUNTIME_ENV_FILE"; then
  green "  runtime env updated → $RUNTIME_ENV_FILE"
  # MariaDB reads its MARIADB_* keys only when it initialises an empty volume;
  # later account changes go through the grants step below, so no restart.
  mark "$(svc backend)"
else
  green "  runtime env unchanged → $RUNTIME_ENV_FILE"
fi

step "Creating Podman secrets"
# MariaDB keeps the root password it was initialised with. When
# MARIADB_ROOT_PASSWORD changes and MariaDB is running, set the new one first,
# authenticating with the old one (still mounted in the running container).
new_root_pw="$(env_get MARIADB_ROOT_PASSWORD)"
root_rotated=false
if podman secret exists "$SECRET_DB_ROOT" \
   && [ "$(podman secret inspect --showsecret --format '{{.SecretData}}' "$SECRET_DB_ROOT")" != "$new_root_pw" ] \
   && systemctl --user is-active --quiet "$(svc mariadb)"; then
  # An earlier run may have changed the password and then failed before it
  # stored the secret: if the new password already works, only the secret is
  # left to update. (The password goes in on stdin, never on a command line.)
  if printf '%s' "$new_root_pw" | podman exec -i "$CTR_MARIADB" \
       sh -c 'MYSQL_PWD="$(cat)" exec mariadb -uroot -e "SELECT 1"' >/dev/null 2>&1; then
    green "  MariaDB already has the new root password (earlier run); updating the secret only"
  else
    step "Changing the MariaDB root password"
    root_sql_pw="${new_root_pw//\\/\\\\}"; root_sql_pw="${root_sql_pw//\'/\'\'}"
    printf "ALTER USER 'root'@'localhost' IDENTIFIED BY '%s';\n" "$root_sql_pw" | db_root_sql
    unset root_sql_pw
  fi
  root_rotated=true
fi
if secret_put "$SECRET_DB_ROOT" "$new_root_pw"; then
  green "  $SECRET_DB_ROOT (created/updated)"
else
  green "  $SECRET_DB_ROOT (unchanged)"
fi
if [ "$root_rotated" = "true" ]; then
  # The running container still has the old secret mounted, so everything that
  # runs as root inside it (grants, backup.sh, restore.sh) fails until it is
  # re-created. Restart it with the other changes, after the new units are
  # installed and the pod re-created if needed (stop block below; it is
  # started again before the grants). Should this run fail before that, the
  # next run finds the container stale (check below) and restarts it then.
  mark "$(svc mariadb)"
  ROOT_RESTARTED=true
fi
if secret_put "$SECRET_DB_APP" "$(env_get DB_PASSWORD)"; then
  green "  $SECRET_DB_APP (created/updated)"
else
  green "  $SECRET_DB_APP (unchanged)"
fi
if secret_put "$SECRET_DB_MIGRATE" "$(env_get DB_MIGRATE_PASSWORD)"; then
  green "  $SECRET_DB_MIGRATE (created/updated)"
else
  green "  $SECRET_DB_MIGRATE (unchanged)"
fi
if [ "$BOOTSTRAP_ON" = "true" ]; then
  if secret_put "$SECRET_BOOTSTRAP" "$(env_get BOOTSTRAP_ADMIN_PASSWORD)"; then
    green "  $SECRET_BOOTSTRAP (created/updated)"
  else
    green "  $SECRET_BOOTSTRAP (unchanged)"
  fi
fi
# A disabled bootstrap secret is dropped once the backend no longer uses it (end).

# Restarts follow what each running container actually has mounted, not what
# this run changed: a secret replaced by an earlier run that failed before its
# restart is still caught here.
# MariaDB reads the app password only when it initialises an empty data volume
# (install.sh sets it with ALTER USER after that), so a changed app password
# restarts the backend alone, not the database.
if container_secrets_stale "$CTR_MARIADB" "$SECRET_DB_APP"; then
  green "  $CTR_MARIADB holds an outdated root password secret: will restart"
  mark "$(svc mariadb)"
fi
for c in backend phpmyadmin; do
  if container_secrets_stale "api-manager-$c$SFX"; then
    green "  api-manager-$c$SFX holds an outdated secret: will restart"
    mark "$(svc "$c")"
  fi
done

# ── Quadlet units ─────────────────────────────────────────────────────────────
# Render each unit to a temp file and install it only when it differs, so a
# re-run knows exactly which services need a restart.
step "Installing runtime Quadlet units → $SYSTEMD_DIR"
# Scratch space inside the repo (git- and build-ignored), not the host /tmp.
render_tmp="$(mktemp -d "$ROOT_DIR/.render.XXXXXX")"
trap 'rm -rf "$render_tmp"' EXIT

# $1 = unit in quadlet/, $2 = service it generates (or "" for volumes).
install_unit() {
  local src="$1" service="$2" dest tmp
  dest="$(unit_dest "$src")"
  tmp="$render_tmp/$(basename "$dest")"
  cp "$src" "$tmp"
  case "$(basename "$src")" in
    api-manager-pod.pod)
      if [ "$ENABLE_PHPMYADMIN" = "true" ]; then
        sed -i -E "s/^#(PublishPort=(127\\.0\\.0\\.1:)?${PMA_PORT_BASE}:${PMA_PORT_BASE})\$/\\1/" "$tmp"
      fi ;;
    api-manager-backend.container)
      if [ "$BOOTSTRAP_ON" != "true" ]; then
        sed -i -E '/^(Secret=api-manager-bootstrap-pw,|Environment=BOOTSTRAP_ADMIN_PASSWORD_FILE=)/d' "$tmp"
      fi ;;
  esac
  render_file "$tmp"
  if [ -f "$dest" ] && cmp -s "$tmp" "$dest"; then
    green "  $(basename "$dest") (unchanged)"
    return 0
  fi
  cp "$tmp" "$dest"
  green "  $(basename "$dest") (updated)"
  if [ "$(basename "$src")" = "api-manager-pod.pod" ]; then POD_CHANGED=true; fi
  if [ -n "$service" ]; then mark "$service"; fi
}

install_unit "$QUADLET_DIR/api-manager-pod.pod" "$POD_SERVICE"
for v in db caddy-config caddy-data backups; do
  install_unit "$QUADLET_DIR/api-manager-$v.volume" ""
done
for c in mariadb backend frontend edge; do
  install_unit "$QUADLET_DIR/api-manager-$c.container" "$(svc "$c")"
done

pma_dest="$(unit_dest "$QUADLET_DIR/api-manager-phpmyadmin.container")"
if [ "$ENABLE_PHPMYADMIN" = "true" ]; then
  # Made once and kept: a new key would only log out open phpMyAdmin sessions.
  if ! podman secret exists "$SECRET_PMA_BLOWFISH"; then
    secret_put "$SECRET_PMA_BLOWFISH" \
      "$(printf "<?php\n\$cfg['blowfish_secret'] = '%s';\n" "$(random_secret 32)")" || true
    green "  $SECRET_PMA_BLOWFISH (created)"
  fi
  install_unit "$QUADLET_DIR/api-manager-phpmyadmin.container" "$(svc phpmyadmin)"
elif [ -f "$pma_dest" ]; then
  # Stop it before its unit goes, or it keeps running with its port published.
  systemctl --user stop "$(svc phpmyadmin)" 2>/dev/null || true
  RESTARTED+=("$(svc phpmyadmin) (stopped, disabled)")
  rm -f "$pma_dest"
  secret_drop "$SECRET_PMA_BLOWFISH"
  green "  phpMyAdmin stopped and its unit removed (disabled)"
else
  green "  phpMyAdmin skipped (pass --enable-phpmyadmin or set ENABLE_PHPMYADMIN=true)"
fi

# Units older installs wrote that no longer exist in quadlet/.
for stale in "api-manager-dev$SFX.volume" \
             "api-manager-tls$SFX.volume" "api-manager-jwt$SFX.volume"; do
  if [ -f "$SYSTEMD_DIR/$stale" ]; then
    rm -f "$SYSTEMD_DIR/$stale"
    green "  removed stale $stale"
  fi
done
green "  Dev Quadlet is managed separately via scripts/dev.sh"

step "Reloading systemd user daemon"
systemctl --user daemon-reload

# ── build images ──────────────────────────────────────────────────────────────
image_id() { podman image inspect --format '{{.Id}}' "$1" 2>/dev/null || true; }
# --if-changed: an image already built from the same files is kept, so a re-run
# with nothing changed restarts nothing (job builds would make a new ID).
"$ROOT_DIR/scripts/build.sh" --if-changed
# Restart a service whose running container was created from another image than
# the tag now points at, not just when this run built a new one: an image built
# by an earlier, failed run (or by build.sh on its own) is applied too.
for c in backend frontend; do
  ctr="api-manager-$c$SFX"; img="IMAGE_${c^^}"
  if podman container exists "$ctr" \
     && [ "$(podman container inspect --format '{{.Image}}' "$ctr")" != "$(image_id "${!img}")" ]; then
    green "  $ctr runs an older image: will restart"
    mark "$(svc "$c")"
  fi
done

# ── Caddyfile ─────────────────────────────────────────────────────────────────
step "Rendering the Caddyfile"
systemctl --user start "api-manager-caddy-config$SFX-volume.service"
caddy_input="$render_tmp/Caddyfile"
cp "$CADDYFILE" "$caddy_input"
max_body="$(env_get PROXY_MAX_REQUEST_BYTES)"
if ! [[ "$max_body" =~ ^[0-9]+$ ]]; then max_body=10485760; fi
sed -i -e "s/__PROXY_MAX_REQUEST_BYTES__/$max_body/" -e "s/__GATEWAY_PORT__/$API_PORT/" "$caddy_input"
if [ "$ENABLE_PHPMYADMIN" = "true" ]; then
  pma_user="$(env_get PMA_AUTH_USER)"
  pma_pw="$(env_get PMA_AUTH_PASSWORD)"
  if ! [[ "$pma_user" =~ ^[A-Za-z0-9._-]{1,64}$ ]]; then
    red "ERROR: PMA_AUTH_USER must be 1-64 letters, digits, '.', '_' or '-'."
    exit 1
  fi
  # bcrypt hash made inside the caddy image (password on stdin). Kept in .env
  # with a fingerprint of the password, so it is only remade when the password
  # changes (a new salt each run would change the Caddyfile every time).
  pma_fp="$(printf '%s' "$pma_pw" | sha256sum | cut -c1-64)"
  pma_hash="$(env_get PMA_AUTH_HASH)"
  if [ -z "$pma_hash" ] || [ "$(env_get PMA_AUTH_HASH_FOR)" != "$pma_fp" ]; then
    pma_hash="$(printf '%s\n' "$pma_pw" | podman run --rm -i "$CADDY_IMAGE" caddy hash-password | tail -n1)"
    if ! [[ "$pma_hash" =~ ^\$2[aby]\$[0-9]{2}\$[./A-Za-z0-9]{53}$ ]]; then
      red "ERROR: caddy hash-password returned no bcrypt hash."
      exit 1
    fi
    env_set PMA_AUTH_HASH "$pma_hash"
    env_set PMA_AUTH_HASH_FOR "$pma_fp"
    env_save "$ENV_FILE"
  fi
  pma_block="$(cat "$CADDYFILE_PMA")"
  pma_block="${pma_block//__PMA_AUTH_USER__/$pma_user}"
  pma_block="${pma_block//__PMA_AUTH_HASH__/$pma_hash}"
  printf '%s\n' "$pma_block" >> "$caddy_input"
fi
render_file "$caddy_input"
current_caddy="$render_tmp/Caddyfile.current"
podman run --rm -v "$CADDY_CONFIG_VOLUME":/etc/caddy:ro,Z "$BUSYBOX_IMAGE" \
  sh -c 'cat /etc/caddy/Caddyfile 2>/dev/null || true' > "$current_caddy"
CADDY_CHANGED=false
if ! cmp -s "$caddy_input" "$current_caddy"; then CADDY_CHANGED=true; mark "$(svc edge)"; fi
# Validate before it goes live, so a bad edit never takes the edge down.
if ! validate_out="$(podman run --rm -i "$CADDY_IMAGE" \
       sh -c 'cat > /tmp/Caddyfile && caddy validate --adapter caddyfile --config /tmp/Caddyfile 2>&1' \
       < "$caddy_input")"; then
  red "ERROR: the rendered Caddyfile does not validate:"
  printf '%s\n' "$validate_out" | grep -vE '"level":"info"' | tail -n 20 >&2
  exit 1
fi

# ── stop what must restart ────────────────────────────────────────────────────
# A changed pod unit (published ports, exit policy) needs the whole pod
# re-created. Any other change stops only the services it affects: the units
# depend on each other with Wants= + After= alone, so stopping one leaves the
# rest running. Stopped services are started again below (MariaDB first, the
# backend after the migrations).
# Anything but inactive/failed counts as running: a crash-looping backend sits
# in "activating (auto-restart)", and systemd would otherwise start it again
# on the new image before the migrations have run.
is_active() {
  case "$(systemctl --user is-active "$1" 2>/dev/null)" in
    active|activating|deactivating|reloading|refreshing) return 0 ;;
    *) return 1 ;;
  esac
}
if [ "$POD_CHANGED" = "true" ] && is_active "$POD_SERVICE"; then
  step "Pod unit changed: stopping the pod so it is re-created"
  systemctl --user stop "$(svc edge)" "$(svc phpmyadmin)" "$(svc frontend)" "$(svc backend)" "$(svc mariadb)" 2>/dev/null || true
  systemctl --user stop "$POD_SERVICE" || true
  RESTARTED+=("$POD_SERVICE (and every container in it)")
else
  for s in "$(svc edge)" "$(svc phpmyadmin)" "$(svc frontend)" "$(svc backend)" "$(svc mariadb)"; do
    if [ -n "${RESTART[$s]-}" ] && is_active "$s"; then
      step "Stopping $s to apply changes"
      systemctl --user stop "$s"
      if [ "$s" = "$(svc mariadb)" ] && [ "$ROOT_RESTARTED" = "true" ]; then
        RESTARTED+=("$s (root password)")
      else
        RESTARTED+=("$s")
      fi
    fi
  done
fi

if [ "$CADDY_CHANGED" = "true" ]; then
  step "Writing Caddyfile into $CADDY_CONFIG_VOLUME"
  podman run --rm -i -v "$CADDY_CONFIG_VOLUME":/etc/caddy:Z "$BUSYBOX_IMAGE" \
    sh -c 'cat > /etc/caddy/Caddyfile' < "$caddy_input"
  green "  Caddyfile written"
else
  green "  Caddyfile unchanged"
fi

# ── database ──────────────────────────────────────────────────────────────────
step "Starting the pod and MariaDB (waits for its healthcheck)"
systemctl --user start "$POD_SERVICE"
systemctl --user start "$(svc mariadb)"
RETRIES="${DB_WAIT_RETRIES:-60}"
db_ready=false
for attempt in $(seq 1 "$RETRIES"); do
  if db_healthy; then db_ready=true; break; fi
  printf '  attempt %d/%d...\r' "$attempt" "$RETRIES"
  sleep 2
done
if [ "$db_ready" != "true" ]; then
  red "ERROR: Database not ready after $RETRIES attempts."
  exit 1
fi
green "  MariaDB ready"

# Account setup as root (password read inside the container; the SQL with the
# app and migrator passwords goes in on stdin). The runtime user gets DML only;
# the migrator gets DDL and is used only by the migrate container.
step "Applying database accounts and grants"
sql_str() { local s="${1//\\/\\\\}"; printf "'%s'" "${s//\'/\'\'}"; }
{
  printf 'CREATE DATABASE IF NOT EXISTS `%s` CHARACTER SET utf8mb4 COLLATE utf8mb4_uca1400_ai_ci;\n' "$DB_NAME"
  for pair in "$DB_APP_USER:DB_PASSWORD" "$DB_MIGRATE_USER:DB_MIGRATE_PASSWORD"; do
    user="${pair%%:*}"; pw="$(env_get "${pair#*:}")"
    printf "CREATE USER IF NOT EXISTS '%s'@'%%' IDENTIFIED BY %s;\n" "$user" "$(sql_str "$pw")"
    printf "ALTER USER '%s'@'%%' IDENTIFIED BY %s;\n" "$user" "$(sql_str "$pw")"
    printf "REVOKE ALL PRIVILEGES, GRANT OPTION FROM '%s'@'%%';\n" "$user"
  done
  printf "GRANT SELECT, INSERT, UPDATE, DELETE ON \`%s\`.* TO '%s'@'%%';\n" "$DB_NAME" "$DB_APP_USER"
  printf "GRANT ALL PRIVILEGES ON \`%s\`.* TO '%s'@'%%';\n" "$DB_NAME" "$DB_MIGRATE_USER"
  # Root is localhost-only (MARIADB_ROOT_HOST). Volumes made by older images
  # (11.4, before this was set) still have root@'%' with the first password.
  printf "DROP USER IF EXISTS 'root'@'%%';\n"
  printf 'FLUSH PRIVILEGES;\n'
} | db_root_sql || {
  red "ERROR: could not apply grants as root: the root password in the $SECRET_DB_ROOT secret"
  red "does not match MariaDB's. install.sh changes it only while MariaDB is running; if"
  red "MARIADB_ROOT_PASSWORD was changed while it was stopped, set .env back to the password"
  red "MariaDB has, re-run install.sh, then change it again with MariaDB running."
  exit 1
}
# Any other account with rights on the app database is left over from an
# earlier DB_USER/DB_MIGRATE_USER: take those rights away (the account stays).
stale_grants="$(printf "SELECT User, Host, Db FROM mysql.db WHERE REPLACE(Db, '\\\\_', '_') = %s AND User NOT IN (%s, %s, 'root');\n" \
  "$(sql_str "$DB_NAME")" "$(sql_str "$DB_APP_USER")" "$(sql_str "$DB_MIGRATE_USER")" | db_root_sql)"
if [ -n "$stale_grants" ]; then
  while IFS=$'\t' read -r s_user s_host s_db; do
    yellow "  revoking rights on $s_db from old account '$s_user'@'$s_host' (no longer DB_USER/DB_MIGRATE_USER)"
    printf 'REVOKE ALL PRIVILEGES ON `%s`.* FROM %s@%s;\n' "${s_db//\`/\`\`}" "$(sql_str "$s_user")" "$(sql_str "$s_host")" | db_root_sql
  done <<< "$stale_grants"
  yellow "  The old accounts still exist; drop them in MariaDB when nothing uses them."
fi
green "  $DB_APP_USER: SELECT, INSERT, UPDATE, DELETE on $DB_NAME"
green "  $DB_MIGRATE_USER: all privileges on $DB_NAME (migrations only)"

step "Running database migrations (as $DB_MIGRATE_USER)"
podman rm -f "$CTR_MIGRATE" >/dev/null 2>&1 || true
podman run --rm \
  --name "$CTR_MIGRATE" \
  --pod "$POD_NAME" \
  --cap-drop=ALL --security-opt=no-new-privileges \
  --read-only --tmpfs /tmp:rw,nosuid,nodev,size=64m \
  --env DB_HOST=127.0.0.1 --env DB_PORT=3306 \
  --env DB_DATABASE="$DB_NAME" --env DB_USER="$DB_MIGRATE_USER" \
  --secret "$SECRET_DB_MIGRATE,type=mount,target=db-migrate-pw,uid=10001,gid=10001,mode=0400" \
  --env DB_PASSWORD_FILE=/run/secrets/db-migrate-pw \
  "$IMAGE_MIGRATE"

SEED_DATA="$(env_get SEED_DATA)"; SEED_DATA="${SEED_DATA:-false}"
SEED_ACCESS_LOGS="$(env_get SEED_ACCESS_LOGS)"; SEED_ACCESS_LOGS="${SEED_ACCESS_LOGS:-false}"
if [ "$SEED_DATA" = "true" ] || [ "$SEED_ACCESS_LOGS" = "true" ]; then
  step "Seeding database"
  seed_run "$SEED_DATA" "$SEED_ACCESS_LOGS" "$(env_get SEED_USER_PASSWORD)"
fi

# ── app ───────────────────────────────────────────────────────────────────────
step "Starting backend, frontend and edge"
# Starting the frontend stops a running dev UI (Conflicts=): say so.
if [ "$(systemctl --user is-active "$(svc dev-ui)" 2>/dev/null || true)" = "active" ]; then
  RESTARTED+=("$(svc dev-ui) (stopped, production frontend back)")
fi
systemctl --user start "$(svc backend)" "$(svc frontend)" "$(svc edge)"
if [ "$ENABLE_PHPMYADMIN" = "true" ]; then
  systemctl --user start "$(svc phpmyadmin)"
fi
# The backend unit no longer mounts a disabled bootstrap secret: drop it.
if [ "$BOOTSTRAP_ON" != "true" ]; then secret_drop "$SECRET_BOOTSTRAP"; fi

step "Waiting for the services to pass their healthchecks"
health_ctrs=("$CTR_BACKEND" "$CTR_FRONTEND" "$CTR_EDGE")
if [ "$ENABLE_PHPMYADMIN" = "true" ]; then health_ctrs+=("$CTR_PHPMYADMIN"); fi
if ! wait_healthy "${health_ctrs[@]}"; then
  red "Install finished, but the services above are not healthy. Check: journalctl --user -u $(svc backend)"
  exit 1
fi

# ── done ──────────────────────────────────────────────────────────────────────
green ""
green "API Manager installed successfully${JOB:+ (job $JOB)}"
if [ "${#RESTARTED[@]}" -gt 0 ]; then
  green "  Restarted to apply changes: ${RESTARTED[*]}"
else
  green "  Restarted to apply changes: nothing (no running service was affected)"
fi
green "  Admin UI + API: https://${ADMIN_HOST}:${WEB_PORT}  (API under /api)"
green "  Gateway:        https://${GATEWAY_HOST}:${API_PORT}  (proxied APIs only)"
if [ "$ENABLE_PHPMYADMIN" = "true" ]; then
  green "  phpMyAdmin:     https://pma.localhost:${PMA_PORT}  (basic auth: PMA_AUTH_USER / PMA_AUTH_PASSWORD in .env)"
else
  green "  phpMyAdmin:     disabled"
fi
green "  API docs:       https://${ADMIN_HOST}:${WEB_PORT}/api/docs when DOCS_ENABLED=true"
green ""
yellow "Note: TLS certs come from Caddy's internal CA and are not trusted by your"
yellow "browser. Accept the warning for each host you open. Ports listen on 127.0.0.1 only."
