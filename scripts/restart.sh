#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 UncleJS
# restart.sh — restart API Manager: the whole stack (stop.sh, then start.sh),
# or only the services named. A named service restarts on its own; the others
# keep running (the units depend on each other with Wants= + After= only).
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/common.sh
source "$DIR/common.sh"

usage() {
  printf 'Usage: %s [mariadb|backend|frontend|edge|phpmyadmin ...]\n' "$(basename "$0")"
  printf '  no argument  restart everything: runs stop.sh, then start.sh\n'
  printf '  service(s)   restart only those services, then wait for their healthchecks\n'
  printf 'Env: JOB=<slug>, PORT_OFFSET=<n> select a job install.\n'
}

if [ "$#" -eq 0 ]; then
  "$DIR/stop.sh"
  "$DIR/start.sh"
  exit 0
fi

services=() ctrs=() db=false
for arg in "$@"; do
  case "$arg" in
    -h|--help) usage; exit 0 ;;
    mariadb) services+=("$(svc mariadb)"); db=true ;;
    backend|frontend|edge|phpmyadmin)
      if ! systemctl --user cat "$(svc "$arg")" >/dev/null 2>&1; then
        red "ERROR: $(svc "$arg") is not installed."; exit 1
      fi
      services+=("$(svc "$arg")"); ctrs+=("api-manager-$arg$SFX") ;;
    *) usage >&2; exit 1 ;;
  esac
done

systemctl --user start "$POD_SERVICE"
step "Restarting ${services[*]}"
# MariaDB's unit is ready only once its healthcheck passes (Notify=healthy), so
# this returns when the database is back.
systemctl --user restart "${services[@]}"
if [ "$db" = "true" ]; then green "  MariaDB healthy"; fi
if [ "${#ctrs[@]}" -gt 0 ]; then
  step "Waiting for the services to pass their healthchecks"
  wait_healthy "${ctrs[@]}"
fi
