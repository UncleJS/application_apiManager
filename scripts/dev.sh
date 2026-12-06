#!/usr/bin/env bash
# dev.sh — build the dev container image and restart the dev unit.
# Run this after any source code changes during development.
set -euo pipefail

# shellcheck source=scripts/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"
case "${1:-}" in
  -h|--help) printf 'Usage: %s\nBuilds the dev image and (re)starts the dev container in the pod.\n' "$(basename "$0")"; exit 0 ;;
esac
QUADLET_SRC="$QUADLET_DIR/api-manager-dev.container"
# Quadlet EnvironmentFile= points at the repo-local .env directly (no host copy).

step "Preparing dev Quadlet unit"

mkdir -p "$SYSTEMD_DIR"
if [ -f "$ENV_FILE" ]; then
  env_load "$ENV_FILE"
  env_normalize_base
  env_save "$ENV_FILE"
fi
dev_dest="$(unit_dest "$QUADLET_SRC")"
cp "$QUADLET_SRC" "$dev_dest"
render_file "$dev_dest"

pod_dest="$(unit_dest "$QUADLET_DIR/api-manager-pod.pod")"
if [ ! -f "$pod_dest" ]; then
  cp "$QUADLET_DIR/api-manager-pod.pod" "$pod_dest"
  render_file "$pod_dest"
fi

systemctl --user daemon-reload

step "Building $IMAGE_DEV"
dev_opts=(--label "$IMAGE_LABEL" --layer-label "$IMAGE_LABEL")
if [ -n "$JOB" ]; then dev_opts+=(--layers=false); fi
podman build "${dev_opts[@]}" -f "$ROOT_DIR/Containerfile.dev" -t "$IMAGE_DEV" "$ROOT_DIR"

step "Restarting $(svc dev)"
systemctl --user start "$POD_SERVICE" >/dev/null 2>&1 || true
systemctl --user restart "$(svc dev)"

green ""
green "Dev container rebuilt and restarted."
green "Run commands inside it with:"
green "  podman exec -it $CTR_DEV sh               # shell"
green "  podman exec -it $CTR_DEV sh -lc 'cd /workspace/backend && bun run dev'"
green "  podman exec -it $CTR_DEV sh -lc 'cd /workspace/frontend && bun run dev'"
