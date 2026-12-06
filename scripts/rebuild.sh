#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 UncleJS
# rebuild.sh — rebuild backend and/or frontend images and restart only those
# services. The other containers keep running: the units depend on each other
# with Wants= + After= only (see "Service dependencies" in docs/operations.md).
# Usage:
#   scripts/rebuild.sh            # rebuild both
#   scripts/rebuild.sh backend    # rebuild backend only
#   scripts/rebuild.sh frontend   # rebuild frontend only
# Schema changes (new migrations) need scripts/install.sh, which runs them.
set -euo pipefail

# shellcheck source=scripts/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"
TARGET="${1:-both}"

# Rebuild image $1 (build.sh target) and restart its service, then wait for its
# container's healthcheck.
rebuild() {
  local what="$1" ctr="$2"
  "$ROOT_DIR/scripts/build.sh" "$what"
  step "Restarting $(svc "$what")"
  # Starting the pod (if it is down) brings up MariaDB only; the app units
  # start on their own (StartWithPod=false).
  systemctl --user start "$POD_SERVICE"
  if [ "$what" = "frontend" ] \
     && [ "$(systemctl --user is-active "$(svc dev-ui)" 2>/dev/null || true)" = "active" ]; then
    yellow "  $(svc dev-ui) stopped, production frontend back"
  fi
  systemctl --user restart "$(svc "$what")"
  wait_healthy "$ctr"
  green "  ${what^} rebuilt and restarted"
}

case "$TARGET" in
  backend)  rebuild backend "$CTR_BACKEND" ;;
  frontend) rebuild frontend "$CTR_FRONTEND" ;;
  both)     rebuild backend "$CTR_BACKEND"; rebuild frontend "$CTR_FRONTEND" ;;
  -h|--help)
    printf 'Usage: %s [backend|frontend|both]\n' "$(basename "$0")"
    printf 'Rebuilds the image(s) and restarts only the matching service(s).\n'
    printf 'Schema changes need scripts/install.sh (it runs the migrations).\n'
    printf 'Env: JOB=<slug> selects a job install.\n'
    exit 0 ;;
  *)
    printf 'Usage: %s [backend|frontend|both]\n' "$(basename "$0")" >&2
    exit 1
    ;;
esac

green ""
green "Rebuild complete."
