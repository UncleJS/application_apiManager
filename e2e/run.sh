#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 UncleJS
# run.sh — run the Playwright e2e suite against an installed, running stack.
# The browser runs in a throwaway container joined to the app's pod, so it
# reaches https://admin.localhost:<web port> over the pod's loopback. Nothing
# is installed on the host; the spec files are streamed in with tar.
#
# The suite needs a fresh install: the bootstrap global-admin must still have
# its first password (BOOTSTRAP_ADMIN_PASSWORD in .env).
set -euo pipefail

PW_VERSION=1.65.2
AXE_VERSION=4.14.1
PW_IMAGE="mcr.microsoft.com/playwright:v${PW_VERSION}-noble"

usage() {
  cat <<EOF
Usage: e2e/run.sh [--keep-image] [-- <playwright test args>]
  --keep-image  keep the Playwright image ($PW_IMAGE) afterwards
                (removed by default, unless another container uses it)
Env: JOB=<slug> PORT_OFFSET=<n> select a job install, as for scripts/*.sh.
EOF
}

KEEP_IMAGE=false
PW_ARGS=()
while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --keep-image) KEEP_IMAGE=true ;;
    --) shift; PW_ARGS=("$@"); break ;;
    *) printf 'Unknown option: %s\n' "$1" >&2; usage >&2; exit 1 ;;
  esac
  shift
done

# shellcheck source=../scripts/common.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/scripts/common.sh"

if ! podman pod exists "$POD_NAME"; then
  printf 'Pod %s is not running; install and start it first (scripts/install.sh, scripts/start.sh).\n' "$POD_NAME" >&2
  exit 1
fi
[ -f "$ENV_FILE" ] || { printf 'No %s; run scripts/install.sh first.\n' "$ENV_FILE" >&2; exit 1; }
env_load "$ENV_FILE"
E2E_ADMIN_PASSWORD="$(env_get BOOTSTRAP_ADMIN_PASSWORD)"
if [ -z "$E2E_ADMIN_PASSWORD" ]; then
  printf 'BOOTSTRAP_ADMIN_PASSWORD is not set in %s\n' "$ENV_FILE" >&2
  exit 1
fi
export E2E_ADMIN_PASSWORD

CTR_E2E="api-manager-e2e$SFX"
podman rm -f "$CTR_E2E" >/dev/null 2>&1 || true

cleanup() {
  podman rm -f "$CTR_E2E" >/dev/null 2>&1 || true
  if [ "$KEEP_IMAGE" != "true" ]; then
    if [ -z "$(podman ps -a --filter "ancestor=$PW_IMAGE" -q)" ]; then
      podman rmi "$PW_IMAGE" >/dev/null 2>&1 || true
    else
      printf 'Kept %s: another container uses it.\n' "$PW_IMAGE"
    fi
  fi
}
trap cleanup EXIT

# The password goes in by name (-e NAME), so it is not on the command line.
tar -C "$ROOT_DIR/e2e" --exclude=run.sh -cf - . | podman run --rm -i \
  --name "$CTR_E2E" \
  --pod "$POD_NAME" \
  --label "$IMAGE_LABEL" \
  -e E2E_ADMIN_PASSWORD \
  -e E2E_BASE_URL="https://$ADMIN_HOST:$WEB_PORT" \
  -e PW_VERSION="$PW_VERSION" -e AXE_VERSION="$AXE_VERSION" \
  --entrypoint bash \
  "$PW_IMAGE" -c '
    set -euo pipefail
    mkdir -p /e2e && cd /e2e && tar -xf -
    printf "{\"type\":\"module\",\"private\":true}\n" > package.json
    npm install --no-save --no-audit --no-fund --loglevel=error \
      "@playwright/test@$PW_VERSION" "@axe-core/playwright@$AXE_VERSION" >/dev/null
    npx playwright test "$@"
  ' e2e "${PW_ARGS[@]}"
