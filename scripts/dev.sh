#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 UncleJS
# dev.sh — build the dev container image and (re)start the dev unit.
# Run this after any source code change: the sources are copied into the image
# at build time (no bind mounts). The dev container runs on its own, outside the
# app pod, as a non-root user, with no .env and no secrets: it is for tests and
# tools, e.g.
#   podman exec api-manager-dev sh -lc 'cd /workspace/backend && bun test'
set -euo pipefail

# shellcheck source=scripts/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"
case "${1:-}" in
  -h|--help)
    printf 'Usage: %s\n' "$(basename "$0")"
    printf 'Builds the dev image from the current sources and (re)starts the dev container\n'
    printf '(isolated: not in the app pod, non-root, no .env or secrets).\n'
    printf 'Env: JOB=<slug> builds and runs the job-suffixed dev container.\n'
    exit 0 ;;
  "") ;;
  *) printf 'Unknown argument: %s\n' "$1" >&2; exit 1 ;;
esac
QUADLET_SRC="$QUADLET_DIR/api-manager-dev.container"

step "Preparing dev Quadlet unit"
mkdir -p "$SYSTEMD_DIR"
dev_dest="$(unit_dest "$QUADLET_SRC")"
cp "$QUADLET_SRC" "$dev_dest"
render_file "$dev_dest"
systemctl --user daemon-reload

step "Building $IMAGE_DEV"
dev_opts=(--label "$IMAGE_LABEL" --layer-label "$IMAGE_LABEL")
if [ -n "$JOB" ]; then dev_opts+=(--layers=false); fi
podman build "${dev_opts[@]}" -f "$ROOT_DIR/Containerfile.dev" -t "$IMAGE_DEV" "$ROOT_DIR"

step "Restarting $(svc dev)"
systemctl --user restart "$(svc dev)"

green ""
green "Dev container rebuilt and restarted."
green "Run commands inside it with:"
green "  podman exec -it $CTR_DEV sh                                      # shell"
green "  podman exec $CTR_DEV sh -lc 'cd /workspace/backend && bun test'  # backend tests"
green "  podman exec $CTR_DEV sh -lc 'cd /workspace/frontend && bun test' # frontend tests"
