#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 UncleJS
# build.sh — build (or rebuild) the API Manager backend (+ migrate) and frontend images.
# Usage:
#   scripts/build.sh --no-cache   # rebuild all layers, re-pull base images (take OS fixes)
#   scripts/build.sh --if-changed # skip an image whose build context is unchanged
#   scripts/build.sh              # build both
#   scripts/build.sh backend      # backend only
#   scripts/build.sh frontend     # frontend only
set -euo pipefail
# shellcheck source=scripts/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

NOCACHE=false
IF_CHANGED=false
TARGET=both
for arg in "$@"; do
  case "$arg" in
    --no-cache) NOCACHE=true ;;
    --if-changed) IF_CHANGED=true ;;
    *) TARGET="$arg" ;;
  esac
done
case "$TARGET" in
  -h|--help)
    printf 'Usage: %s [--no-cache] [--if-changed] [backend|frontend|both]\n' "$(basename "$0")"
    printf '  --no-cache    rebuild every layer and re-pull the base images\n'
    printf '  --if-changed  skip an image already built from the same build context\n'
    printf '                (files and Containerfile); install.sh uses this.\n'
    printf '                The fingerprint covers the mode, path and content of each\n'
    printf '                file git lists (tracked or untracked) that .containerignore\n'
    printf '                does not exclude, matched with gitignore rules: a bare\n'
    printf '                name there matches in every folder, not only at the top.\n'
    printf 'Env: JOB=<slug> builds job-suffixed image tags.\n'
    exit 0 ;;
  backend|frontend|both) ;;
  *) printf 'Usage: %s [--no-cache] [--if-changed] [backend|frontend|both]\n' "$(basename "$0")" >&2; exit 1 ;;
esac

# The final image and every intermediate layer image carry the repo label, so
# uninstall.sh can remove the build cache without touching other repos. Job
# builds keep no layer cache, so a job and the main install never share layers.
build_opts=(--label "$IMAGE_LABEL" --layer-label "$IMAGE_LABEL")
if [ -n "$JOB" ]; then build_opts+=(--layers=false); fi
if [ "$NOCACHE" = "true" ]; then build_opts+=(--no-cache --pull=newer); fi

# Fingerprint of a build context: the mode, path and SHA-256 of every file
# that goes into the image, in a stable order. The file list comes from git
# (tracked and untracked files, minus deleted ones), filtered by the context's
# .containerignore instead of .gitignore, so files git ignores but the build
# copies (e.g. a local untracked config) still count. Git reads the
# .containerignore patterns with gitignore rules, which match a little more
# widely than the build does (a bare name matches in any folder); a file left
# out only by that difference is not fingerprinted.
# The value is stored on the image as the api-manager.context label, so
# --if-changed knows the image is already built from these files. Without it a
# job build (--layers=false) makes a new image ID every time, and install.sh
# would restart the app on every run.
# Prints nothing outside a git checkout or when any step fails; the image is
# then always built.
context_hash() {
  local dir="$1" list deleted out ign=()
  git -C "$dir" rev-parse --is-inside-work-tree >/dev/null 2>&1 || return 0
  if [ -f "$dir/.containerignore" ]; then ign=(--exclude-from="$dir/.containerignore"); fi
  list="$(git -C "$dir" -c core.quotePath=false ls-files --cached --others "${ign[@]}" -- .)" || return 0
  deleted="$(git -C "$dir" -c core.quotePath=false ls-files --deleted -- .)" || return 0
  if [ -n "$deleted" ]; then
    list="$(grep -vxF -f <(printf '%s\n' "$deleted") <<< "$list" || true)"
  fi
  list="$(LC_ALL=C sort -u <<< "$list")"
  [ -n "$list" ] || return 0
  out="$(cd "$dir" \
    && tr '\n' '\0' <<< "$list" | xargs -0 stat -c '%a %n' -- \
    && tr '\n' '\0' <<< "$list" | xargs -0 sha256sum --)" || return 0
  printf '%s\n' "$out" | sha256sum | cut -c1-64
}

# True when every image named after $1 exists and carries fingerprint $1.
up_to_date() {
  local hash="$1" img; shift
  [ -n "$hash" ] || return 1
  for img in "$@"; do
    [ "$(podman image inspect --format '{{index .Labels "api-manager.context"}}' "$img" 2>/dev/null || true)" = "$hash" ] || return 1
  done
}
skip_build() { [ "$IF_CHANGED" = "true" ] && [ "$NOCACHE" != "true" ] && up_to_date "$@"; }

if [ "$TARGET" != "frontend" ]; then
  hash="$(context_hash "$ROOT_DIR/backend")"
  if skip_build "$hash" "$IMAGE_BACKEND" "$IMAGE_MIGRATE"; then
    step "Backend and migrate images up to date (build context unchanged)"
  else
    step "Building backend image ($IMAGE_BACKEND)"
    podman build "${build_opts[@]}" --label "api-manager.context=$hash" \
      -f "$ROOT_DIR/backend/Containerfile" -t "$IMAGE_BACKEND" "$ROOT_DIR/backend"
    # Same Containerfile, "migrate" target: drizzle-kit + migrations, used by
    # install.sh as a one-shot container (the runtime image has no drizzle-kit).
    step "Building migrate image ($IMAGE_MIGRATE)"
    podman build "${build_opts[@]}" --label "api-manager.context=$hash" --target migrate \
      -f "$ROOT_DIR/backend/Containerfile" -t "$IMAGE_MIGRATE" "$ROOT_DIR/backend"
  fi
fi
if [ "$TARGET" != "backend" ]; then
  hash="$(context_hash "$ROOT_DIR/frontend")"
  if skip_build "$hash" "$IMAGE_FRONTEND"; then
    step "Frontend image up to date (build context unchanged)"
  else
    step "Building frontend image ($IMAGE_FRONTEND)"
    podman build "${build_opts[@]}" --label "api-manager.context=$hash" \
      -f "$ROOT_DIR/frontend/Containerfile" -t "$IMAGE_FRONTEND" "$ROOT_DIR/frontend"
  fi
fi
