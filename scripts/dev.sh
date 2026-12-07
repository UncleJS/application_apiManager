#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 UncleJS
# dev.sh — build the dev container image and (re)start the dev unit.
# Run this after any source code change: the sources are copied into the image
# at build time (no bind mounts). The dev container runs on its own, outside the
# app pod, as a non-root user, with no .env and no secrets: it is for tests and
# tools, e.g.
#   podman exec api-manager-dev sh -lc 'cd /workspace/backend && bun test'
#
# --ui additionally runs `next dev` in the app pod in place of the production
# frontend container, behind the same Caddy (see "Dev UI" in docs/operations.md).
# --ui-stop puts the production frontend back.
set -euo pipefail

# shellcheck source=scripts/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"
UI=false
case "${1:-}" in
  -h|--help)
    printf 'Usage: %s [--ui | --ui-stop]\n' "$(basename "$0")"
    printf 'Builds the dev image from the current sources and (re)starts the dev container\n'
    printf '(isolated: not in the app pod, non-root, no .env or secrets).\n'
    printf '  --ui       also run `next dev` in the app pod instead of the production frontend:\n'
    printf '             the installed, running stack serves the dev UI at the usual admin URL,\n'
    printf '             with /api going to the backend through Caddy exactly as in production.\n'
    printf '  --ui-stop  stop the dev UI and start the production frontend again.\n'
    printf 'Env: JOB=<slug> builds and runs the job-suffixed dev container.\n'
    exit 0 ;;
  --ui) UI=true ;;
  --ui-stop)
    step "Stopping $(svc dev-ui), starting $(svc frontend)"
    systemctl --user stop "$(svc dev-ui)" 2>/dev/null || true
    systemctl --user start "$(svc frontend)"
    if ! wait_healthy "$CTR_FRONTEND"; then
      red "ERROR: the production frontend did not become healthy: see scripts/logs.sh frontend"
      exit 1
    fi
    green "Production frontend is serving https://$ADMIN_HOST:$WEB_PORT again."
    exit 0 ;;
  "") ;;
  *) printf 'Unknown argument: %s\n' "$1" >&2; exit 1 ;;
esac
QUADLET_SRC="$QUADLET_DIR/api-manager-dev.container"
QUADLET_UI="$QUADLET_DIR/api-manager-dev-ui.container"

if [ "$UI" = "true" ]; then
  if ! podman pod exists "$POD_NAME"; then
    red "Pod $POD_NAME does not exist: run scripts/install.sh and scripts/start.sh first."
    exit 1
  fi
  if [ "$(systemctl --user is-active "$(svc edge)" 2>/dev/null || true)" != "active" ]; then
    red "$(svc edge) is not active (the dev UI is served through it): run scripts/start.sh first."
    exit 1
  fi
fi

step "Preparing dev Quadlet unit"
mkdir -p "$SYSTEMD_DIR"
dev_dest="$(unit_dest "$QUADLET_SRC")"
cp "$QUADLET_SRC" "$dev_dest"
render_file "$dev_dest"
if [ "$UI" = "true" ]; then
  ui_dest="$(unit_dest "$QUADLET_UI")"
  cp "$QUADLET_UI" "$ui_dest"
  render_file "$ui_dest"
fi
systemctl --user daemon-reload

step "Building $IMAGE_DEV"
dev_opts=(--label "$IMAGE_LABEL" --layer-label "$IMAGE_LABEL")
if [ -n "$JOB" ]; then dev_opts+=(--layers=false); fi
podman build "${dev_opts[@]}" -f "$ROOT_DIR/Containerfile.dev" -t "$IMAGE_DEV" "$ROOT_DIR"

step "Restarting $(svc dev)"
systemctl --user restart "$(svc dev)"

if [ "$UI" = "true" ]; then
  step "Starting $(svc dev-ui) (stops $(svc frontend))"
  systemctl --user restart "$(svc dev-ui)"
  if ! wait_healthy "$CTR_DEV_UI"; then
    red "ERROR: the dev UI did not become healthy. Restore production with: scripts/dev.sh --ui-stop"
    exit 1
  fi
  green "Dev UI (next dev): https://$ADMIN_HOST:$WEB_PORT  (API under /api, same as production)"
  green "Back to production: scripts/dev.sh --ui-stop"
fi

green ""
green "Dev container rebuilt and restarted."
green "Run commands inside it with:"
green "  podman exec -it $CTR_DEV sh                                      # shell"
green "  podman exec $CTR_DEV sh -lc 'cd /workspace/backend && bun test'  # backend tests"
green "  podman exec $CTR_DEV sh -lc 'cd /workspace/frontend && bun test' # frontend tests"
