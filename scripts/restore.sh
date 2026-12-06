#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 UncleJS
# restore.sh — restore a backup made by scripts/backup.sh from the backups volume.
#   scripts/restore.sh db_2026-12-06_081500.sql.gz         database (dropped and
#                                                         re-created; app stopped meanwhile)
#   scripts/restore.sh caddy-data_2026-12-06_081500.tar   Caddy data volume (edge
#                                                         is stopped meanwhile)
set -euo pipefail
# shellcheck source=scripts/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

FILE=""
YES=false
for arg in "$@"; do
  case "$arg" in
    -y|--yes) YES=true ;;
    -h|--help)
      printf 'Usage: %s [--yes] <file>\n' "$(basename "$0")"
      printf 'Restores <file> from the backups volume (%s):\n' "$BACKUP_VOLUME"
      printf '  db_<yyyy-MM-dd_HHmmss>.sql.gz        drops the database and loads the dump\n'
      printf '  caddy-data_<yyyy-MM-dd_HHmmss>.tar   imports the Caddy data (CA, certificates)\n'
      printf 'List the files with: scripts/backup.sh --list\n'
      printf '  -y, --yes   Do not ask for confirmation (needed when not on a terminal)\n'
      printf 'Env: JOB=<slug> restores into that job install.\n'
      exit 0 ;;
    -*) red "Unknown argument: $arg"; exit 1 ;;
    *) if [ -n "$FILE" ]; then red "Only one file can be restored at a time."; exit 1; fi
       FILE="$arg" ;;
  esac
done
if [ -z "$FILE" ]; then
  red "Usage: $(basename "$0") [--yes] <file>   (list files with scripts/backup.sh --list)"
  exit 1
fi
FILE="$(basename "$FILE")"
TS_RE='[0-9]{4}-[0-9]{2}-[0-9]{2}_[0-9]{6}'
if [[ "$FILE" =~ ^db_${TS_RE}\.sql\.gz$ ]]; then KIND=db
elif [[ "$FILE" =~ ^caddy-data_${TS_RE}\.tar$ ]]; then KIND=caddy
else
  red "ERROR: $FILE is not a backup name (db_<yyyy-MM-dd_HHmmss>.sql.gz or caddy-data_<yyyy-MM-dd_HHmmss>.tar)."
  exit 1
fi

from_backups() {
  podman run --rm -i --name "$CTR_BACKUP" --cap-drop=ALL --security-opt=no-new-privileges \
    --network=none -v "$BACKUP_VOLUME":/backups:ro,Z "$BUSYBOX_IMAGE" sh -c "$@"
}

if ! podman volume exists "$BACKUP_VOLUME"; then
  red "ERROR: the backups volume $BACKUP_VOLUME does not exist."
  exit 1
fi
if ! from_backups 'test -f "/backups/$1"' sh "$FILE"; then
  red "ERROR: $FILE is not in $BACKUP_VOLUME (see scripts/backup.sh --list)."
  exit 1
fi

if [ "$YES" != "true" ]; then
  if [ ! -t 0 ]; then
    red "ERROR: not on a terminal; pass --yes to restore without confirmation."
    exit 1
  fi
  if [ "$KIND" = db ]; then what="the database tables"; else what="Caddy's data (CA, certificates)"; fi
  read -rp "Restore $FILE over $what${JOB:+ of job $JOB}? Type YES: " ans
  if [ "$ans" != "YES" ]; then red "Not confirmed; nothing changed."; exit 1; fi
fi

# A database restore stops every app service (the units only Want each other,
# so each is stopped by name); remember which ones were running and start
# those again afterwards.
APP_SERVICES=("$(svc backend)" "$(svc frontend)" "$(svc edge)" "$(svc phpmyadmin)")
was_active=()
for s in "${APP_SERVICES[@]}"; do
  if systemctl --user is-active --quiet "$s"; then was_active+=("$s"); fi
done
restart_app() {
  if [ "${#was_active[@]}" -gt 0 ]; then
    systemctl --user start "${was_active[@]}"
    green "  started again: ${was_active[*]}"
  fi
}

if [ "$KIND" = db ]; then
  if ! systemctl --user is-active --quiet "$(svc mariadb)" || ! db_healthy; then
    red "ERROR: MariaDB is not running/healthy; start it with scripts/start.sh first."
    exit 1
  fi
  env_load "$RUNTIME_ENV_FILE"
  db_name="$(env_get DB_DATABASE)"
  db_name="${db_name:-api_manager}"
  # The dump must be of this database: it is dropped before the load.
  dump_db="$(from_backups 'gzip -dc "/backups/$1" | grep -m1 "^CREATE DATABASE" | sed -n "s/.*\`\(.*\)\`.*/\1/p"' sh "$FILE" || true)"
  if [ "$dump_db" != "$db_name" ]; then
    red "ERROR: $FILE holds database '${dump_db:-?}', not '$db_name'; nothing changed."
    exit 1
  fi
  step "Stopping the app during the restore"
  systemctl --user stop "${APP_SERVICES[@]}" 2>/dev/null || true
  step "Restoring $FILE"
  # Drop the database first, so tables added by newer migrations do not
  # survive next to an older dump. The dump recreates it (CREATE DATABASE,
  # USE); account rights on it are kept by MariaDB across the drop.
  if { printf 'DROP DATABASE IF EXISTS `%s`;\n' "$db_name"
       from_backups 'gzip -dc "/backups/$1"' sh "$FILE"; } | db_root_sql; then
    green "  database $db_name dropped and restored"
  else
    red "ERROR: restore failed; the app stays stopped (${was_active[*]:-nothing was running})."
    red "Check MariaDB, then retry or restore another dump."
    exit 1
  fi
  restart_app
else
  step "Stopping the edge during the restore"
  systemctl --user stop "$(svc edge)" || true
  systemctl --user start "api-manager-caddy-data$SFX-volume.service"
  step "Importing $FILE into $CADDY_DATA_VOLUME"
  # Empty the volume first so files not in the archive do not survive.
  podman run --rm --cap-drop=ALL --security-opt=no-new-privileges --network=none \
    -v "$CADDY_DATA_VOLUME":/data:Z "$BUSYBOX_IMAGE" \
    sh -c 'find /data -mindepth 1 -maxdepth 1 -exec rm -rf {} +'
  from_backups 'cat "/backups/$1"' sh "$FILE" | podman volume import "$CADDY_DATA_VOLUME" -
  green "  Caddy data restored"
  restart_app
fi
green "Restore of $FILE done."
