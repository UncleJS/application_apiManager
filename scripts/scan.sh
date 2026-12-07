#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 UncleJS
# scan.sh — scan the images this repo builds with Trivy, run in a container.
# Each image is saved (podman save) into the Trivy cache volume and scanned from
# that archive, so Trivy needs no access to the Podman socket. Afterwards the
# Trivy image and its cache volume are removed, unless --keep.
set -euo pipefail
# shellcheck source=scripts/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

KEEP=false
FAIL=false
SEVERITY="HIGH,CRITICAL"
for arg in "$@"; do
  case "$arg" in
    --keep) KEEP=true ;;
    --fail) FAIL=true ;;
    --severity=*) SEVERITY="${arg#--severity=}" ;;
    -h|--help)
      printf 'Usage: %s [--keep] [--fail] [--severity=LIST]\n' "$(basename "$0")"
      printf 'Scans the repo images (localhost/api-manager-*) with %s.\n' "$TRIVY_IMAGE"
      printf '  --keep            Keep the Trivy image and its DB cache volume (%s)\n' "$TRIVY_CACHE_VOLUME"
      printf '  --fail            Exit non-zero when vulnerabilities at SEVERITY are found\n'
      printf '  --severity=LIST   Severities to report (default HIGH,CRITICAL)\n'
      printf 'Env: JOB=<slug> scans that job'"'"'s images.\n'
      exit 0 ;;
    *) red "Unknown argument: $arg"; exit 1 ;;
  esac
done
if ! [[ "$SEVERITY" =~ ^(UNKNOWN|LOW|MEDIUM|HIGH|CRITICAL)(,(UNKNOWN|LOW|MEDIUM|HIGH|CRITICAL))*$ ]]; then
  red "ERROR: --severity takes a comma list of UNKNOWN, LOW, MEDIUM, HIGH, CRITICAL."
  exit 1
fi

images=()
for img in "$IMAGE_BACKEND" "$IMAGE_MIGRATE" "$IMAGE_FRONTEND" "$IMAGE_DEV"; do
  if podman image exists "$img"; then images+=("$img"); fi
done
if [ "${#images[@]}" -eq 0 ]; then
  red "ERROR: no repo images found; build them first (scripts/build.sh)."
  exit 1
fi

cleanup() {
  podman rm -f "$CTR_SCAN" >/dev/null 2>&1 || true
  if [ "$KEEP" = "true" ]; then
    # Drop the image archive only; keep the vulnerability DB cache.
    if podman volume exists "$TRIVY_CACHE_VOLUME"; then
      podman run --rm -v "$TRIVY_CACHE_VOLUME":/cache:Z "$BUSYBOX_IMAGE" rm -rf /cache/input >/dev/null 2>&1 || true
    fi
    yellow "Kept $TRIVY_IMAGE and volume $TRIVY_CACHE_VOLUME (--keep); uninstall.sh removes both."
    return
  fi
  if podman volume exists "$TRIVY_CACHE_VOLUME"; then
    podman volume rm -f "$TRIVY_CACHE_VOLUME" >/dev/null && green "Removed volume $TRIVY_CACHE_VOLUME"
  fi
  if podman image exists "$TRIVY_IMAGE"; then
    if [ -n "$(podman ps -a -q --filter "ancestor=$TRIVY_IMAGE")" ]; then
      yellow "Kept $TRIVY_IMAGE: used by another container"
    elif podman rmi "$TRIVY_IMAGE" >/dev/null 2>&1; then
      green "Removed image $TRIVY_IMAGE"
    fi
  fi
}
trap cleanup EXIT

if ! podman volume exists "$TRIVY_CACHE_VOLUME"; then
  podman volume create --label "$IMAGE_LABEL" "$TRIVY_CACHE_VOLUME" >/dev/null
fi

trivy() {
  podman run --rm --name "$CTR_SCAN" \
    --cap-drop=ALL --security-opt=no-new-privileges \
    -v "$TRIVY_CACHE_VOLUME":/cache:Z \
    "$TRIVY_IMAGE" "$@"
}

# Fetch the vulnerability DB once (the default 5 min timeout is too short on a
# slow link; the GHCR copy is tried when the mirror fails), then scan offline.
step "Updating the Trivy vulnerability DB"
if ! trivy image --cache-dir /cache/trivy --download-db-only --no-progress --timeout 30m \
       --db-repository "$TRIVY_DB_REPOSITORIES"; then
  red "ERROR: could not download the Trivy vulnerability DB."
  exit 1
fi

exit_args=()
if [ "$FAIL" = "true" ]; then exit_args=(--exit-code 1); fi
status=0
for img in "${images[@]}"; do
  step "Scanning $img ($SEVERITY)"
  podman save --format docker-archive "$img" \
    | podman run --rm -i -v "$TRIVY_CACHE_VOLUME":/cache:Z "$BUSYBOX_IMAGE" \
        sh -c 'mkdir -p /cache/input && cat > /cache/input/image.tar'
  if ! trivy image --cache-dir /cache/trivy --input /cache/input/image.tar \
         --skip-db-update --scanners vuln --severity "$SEVERITY" --no-progress \
         --timeout 15m ${exit_args[@]+"${exit_args[@]}"}; then
    status=1
  fi
done

if [ "$status" -ne 0 ]; then
  red "Vulnerabilities at $SEVERITY found (or a scan failed)."
  exit 1
fi
green "Scan finished."
