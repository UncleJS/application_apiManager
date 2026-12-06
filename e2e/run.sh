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
     E2E_ADMIN_NEW_PASSWORD=<pw> the password the suite gives the bootstrap admin;
     if unset, one is generated and saved to e2e/.last-admin-password (mode 600).
After the run, the frontend log must hold no csp-violation reports from it.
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

# The password the suite changes the bootstrap admin to. Taken from the
# environment if set; otherwise generated and saved (mode 600, gitignored) so
# the admin can still sign in after the run. Only the path is printed.
LAST_PW_FILE="$ROOT_DIR/e2e/.last-admin-password"
if [ -z "${E2E_ADMIN_NEW_PASSWORD:-}" ]; then
  E2E_ADMIN_NEW_PASSWORD="e2e-$(random_secret 32)"
  (umask 077 && printf '%s\n' "$E2E_ADMIN_NEW_PASSWORD" > "$LAST_PW_FILE")
  chmod 600 "$LAST_PW_FILE"
  printf 'The admin password after this run is saved in %s\n' "$LAST_PW_FILE"
fi
export E2E_ADMIN_NEW_PASSWORD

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

# CSP / Trusted Types reports the frontend logs from here on count against the run.
LOG_SINCE="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

# The passwords go in by name (-e NAME), so they are not on the command line.
set +e
tar -C "$ROOT_DIR/e2e" --exclude=run.sh --exclude=.last-admin-password -cf - . | podman run --rm -i \
  --name "$CTR_E2E" \
  --pod "$POD_NAME" \
  --label "$IMAGE_LABEL" \
  -e E2E_ADMIN_PASSWORD \
  -e E2E_ADMIN_NEW_PASSWORD \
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
status=$?
set -e

# Every violation the browser reported to /csp-report during the run, enforced
# or report-only. The suite must leave none.
reports="$(podman logs --since "$LOG_SINCE" "$CTR_FRONTEND" 2>&1 | grep 'csp-violation' || true)"
if [ -n "$reports" ]; then
  red "CSP / Trusted Types violations reported to /csp-report during the run:"
  printf '%s\n' "$reports" | sort | uniq -c
  [ "$status" -ne 0 ] || status=1
else
  green "No CSP or Trusted Types violation reports in the $CTR_FRONTEND log."
fi
exit "$status"
