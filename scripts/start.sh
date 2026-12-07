#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 UncleJS
# start.sh — start all API Manager services via the pod unit
set -euo pipefail
# shellcheck source=scripts/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

case "${1:-}" in
  -h|--help) printf 'Usage: %s\nEnv: JOB=<slug>, PORT_OFFSET=<n> select a job install.\n' "$(basename "$0")"; exit 0 ;;
esac

step "Starting api-manager$SFX services..."
systemctl --user start "$POD_SERVICE"
systemctl --user start "$(svc mariadb)" "$(svc backend)" "$(svc frontend)" "$(svc edge)"
pma=false
if systemctl --user cat "$(svc phpmyadmin)" >/dev/null 2>&1; then
  systemctl --user start "$(svc phpmyadmin)"
  pma=true
fi
step "Waiting for the services to pass their healthchecks"
health_ctrs=("$CTR_BACKEND" "$CTR_FRONTEND" "$CTR_EDGE")
if [ "$pma" = "true" ]; then health_ctrs+=("$CTR_PHPMYADMIN"); fi
wait_healthy "${health_ctrs[@]}"
green "Started. Endpoints:"
printf '  Admin UI + API: https://%s:%s  (API under /api)\n' "$ADMIN_HOST" "$WEB_PORT"
printf '  Gateway:        https://%s:%s  (proxied APIs only)\n' "$GATEWAY_HOST" "$API_PORT"
if [ "$pma" = "true" ]; then
  printf '  phpMyAdmin:     https://pma.localhost:%s  (basic auth: PMA_AUTH_USER / PMA_AUTH_PASSWORD in .env)\n' "$PMA_PORT"
fi
printf '  API docs:       https://%s:%s/api/docs when DOCS_ENABLED=true\n' "$ADMIN_HOST" "$WEB_PORT"
