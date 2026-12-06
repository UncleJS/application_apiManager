#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 UncleJS
# build.sh — build (or rebuild) the API Manager backend (+ migrate) and frontend images.
# Usage:
#   scripts/build.sh --no-cache # rebuild all layers, re-pull base images (take OS fixes)
#   scripts/build.sh            # build both
#   scripts/build.sh backend    # backend only
#   scripts/build.sh frontend   # frontend only
set -euo pipefail
# shellcheck source=scripts/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

NOCACHE=false
TARGET=both
for arg in "$@"; do
  case "$arg" in
    --no-cache) NOCACHE=true ;;
    *) TARGET="$arg" ;;
  esac
done
case "$TARGET" in
  -h|--help)
    printf 'Usage: %s [--no-cache] [backend|frontend|both]\n' "$(basename "$0")"
    printf 'Env: JOB=<slug> builds job-suffixed image tags.\n'
    exit 0 ;;
  backend|frontend|both) ;;
  *) printf 'Usage: %s [--no-cache] [backend|frontend|both]\n' "$(basename "$0")" >&2; exit 1 ;;
esac

# The final image and every intermediate layer image carry the repo label, so
# uninstall.sh can remove the build cache without touching other repos. Job
# builds keep no layer cache, so a job and the main install never share layers.
build_opts=(--label "$IMAGE_LABEL" --layer-label "$IMAGE_LABEL")
if [ -n "$JOB" ]; then build_opts+=(--layers=false); fi
if [ "$NOCACHE" = "true" ]; then build_opts+=(--no-cache --pull=newer); fi

if [ "$TARGET" != "frontend" ]; then
  step "Building backend image ($IMAGE_BACKEND)"
  podman build "${build_opts[@]}" -f "$ROOT_DIR/backend/Containerfile" -t "$IMAGE_BACKEND" "$ROOT_DIR/backend"
  # Same Containerfile, "migrate" target: drizzle-kit + migrations, used by
  # install.sh as a one-shot container (the runtime image has no drizzle-kit).
  step "Building migrate image ($IMAGE_MIGRATE)"
  podman build "${build_opts[@]}" --target migrate -f "$ROOT_DIR/backend/Containerfile" -t "$IMAGE_MIGRATE" "$ROOT_DIR/backend"
fi
if [ "$TARGET" != "backend" ]; then
  step "Building frontend image ($IMAGE_FRONTEND)"
  podman build "${build_opts[@]}" -f "$ROOT_DIR/frontend/Containerfile" -t "$IMAGE_FRONTEND" "$ROOT_DIR/frontend"
fi
