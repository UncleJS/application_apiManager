#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 UncleJS
# backup.sh — back up the database and Caddy's data into the backups volume.
#   db_<yyyy-MM-dd_HHmmss>.sql.gz          mariadb-dump --single-transaction (as root,
#                                          password read from the secret inside
#                                          the MariaDB container)
#   caddy-data_<yyyy-MM-dd_HHmmss>.tar     podman volume export of the Caddy data
#                                          volume (internal CA, certificates)
# Time stamps are UTC. Files land in the named volume systemd-api-manager-backups
# (JOB-suffixed); restore with scripts/restore.sh <file>.
set -euo pipefail
# shellcheck source=scripts/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

DO_DB=true
DO_CADDY=true
LIST_ONLY=false
for arg in "$@"; do
  case "$arg" in
    --db-only) DO_CADDY=false ;;
    --caddy-only) DO_DB=false ;;
    --list) LIST_ONLY=true ;;
    -h|--help)
      printf 'Usage: %s [--db-only|--caddy-only] [--list]\n' "$(basename "$0")"
      printf 'Writes db_<yyyy-MM-dd_HHmmss>.sql.gz (mariadb-dump --single-transaction) and\n'
      printf 'caddy-data_<yyyy-MM-dd_HHmmss>.tar (podman volume export) into the backups volume\n'
      printf '(%s). Time stamps are UTC.\n' "$BACKUP_VOLUME"
      printf '  --db-only      Only the database dump\n'
      printf '  --caddy-only   Only the Caddy data volume\n'
      printf '  --list         List the backups in the volume and exit\n'
      printf 'Env: JOB=<slug> backs up that job install.\n'
      printf 'uninstall.sh --purge deletes the backups volume too.\n'
      exit 0 ;;
    *) red "Unknown argument: $arg"; exit 1 ;;
  esac
done
if [ "$DO_DB" = "false" ] && [ "$DO_CADDY" = "false" ]; then
  red "ERROR: --db-only and --caddy-only exclude each other."
  exit 1
fi

# Run a busybox shell with the backups volume at /backups. Extra args: sh -c script + args.
in_backups() {
  podman run --rm -i --name "$CTR_BACKUP" --cap-drop=ALL --security-opt=no-new-privileges \
    --network=none -v "$BACKUP_VOLUME":/backups:Z "$BUSYBOX_IMAGE" sh -c "$@"
}

systemctl --user start "api-manager-backups$SFX-volume.service"
if [ "$LIST_ONLY" = "true" ]; then
  in_backups 'cd /backups && ls -l db_* caddy-data_* 2>/dev/null || echo "(no backups)"'
  exit 0
fi

ts="$(date -u +%Y-%m-%d_%H%M%S)"

if [ "$DO_DB" = "true" ]; then
  if ! systemctl --user is-active --quiet "$(svc mariadb)" || ! db_healthy; then
    red "ERROR: MariaDB is not running/healthy; start it with scripts/start.sh first."
    exit 1
  fi
  env_load "$RUNTIME_ENV_FILE"
  db_name="$(env_get DB_DATABASE)"
  db_name="${db_name:-api_manager}"
  file="db_$ts.sql.gz"
  step "Dumping database $db_name → $BACKUP_VOLUME/$file"
  # Written to a .part file and renamed only when the whole pipeline succeeded.
  if podman exec "$CTR_MARIADB" sh -c \
       'MYSQL_PWD="$(cat /run/secrets/db-root-pw)" exec mariadb-dump -uroot --single-transaction --quick --routines --triggers --events --hex-blob --databases "$1"' \
       sh "$db_name" \
     | in_backups 'gzip -c > "/backups/$1.part"' sh "$file"; then
    in_backups 'mv "/backups/$1.part" "/backups/$1"' sh "$file"
    green "  $file"
  else
    in_backups 'rm -f "/backups/$1.part"' sh "$file" || true
    red "ERROR: database dump failed; no backup written."
    exit 1
  fi
fi

if [ "$DO_CADDY" = "true" ]; then
  file="caddy-data_$ts.tar"
  step "Exporting $CADDY_DATA_VOLUME → $BACKUP_VOLUME/$file"
  if ! podman volume exists "$CADDY_DATA_VOLUME"; then
    yellow "  $CADDY_DATA_VOLUME does not exist yet; skipped"
  elif podman volume export "$CADDY_DATA_VOLUME" | in_backups 'cat > "/backups/$1.part"' sh "$file"; then
    in_backups 'mv "/backups/$1.part" "/backups/$1"' sh "$file"
    green "  $file"
  else
    in_backups 'rm -f "/backups/$1.part"' sh "$file" || true
    red "ERROR: Caddy data export failed."
    exit 1
  fi
fi

green ""
green "Backup done. List with: scripts/backup.sh --list; restore with: scripts/restore.sh <file>"
