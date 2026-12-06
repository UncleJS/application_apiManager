#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 UncleJS
# seed.sh — run the seed script in a one-shot backend container in the pod.
# Usage:
#   scripts/seed.sh                    # uses SEED_DATA + SEED_ACCESS_LOGS from .env
#   SEED_DATA=true scripts/seed.sh     # force seed data
# The DB password comes from the Podman secret, the seed users' password
# (SEED_USER_PASSWORD in .env) goes in on stdin: neither shows in podman inspect.
set -euo pipefail

# shellcheck source=scripts/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"
case "${1:-}" in
  -h|--help)
    printf 'Usage: [SEED_DATA=true] [SEED_ACCESS_LOGS=true] %s\n' "$(basename "$0")"
    printf 'Needs a running install (pod, MariaDB and secrets from install.sh).\n'
    printf 'Env: JOB=<slug> seeds that job install.\n'
    exit 0 ;;
  "") ;;
  *) printf 'Unknown argument: %s\n' "$1" >&2; exit 1 ;;
esac

if [ ! -f "$ENV_FILE" ] || [ ! -f "$RUNTIME_ENV_FILE" ]; then
  red "ERROR: run scripts/install.sh first (.env and .env.runtime are needed)."
  exit 1
fi
if ! podman secret exists "$SECRET_DB_APP" || ! systemctl --user is-active --quiet "$(svc mariadb)"; then
  red "ERROR: MariaDB is not running or the DB secret is missing; run scripts/install.sh or scripts/start.sh."
  exit 1
fi
env_load "$ENV_FILE"
SEED_DATA="${SEED_DATA:-$(env_get SEED_DATA)}"
SEED_ACCESS_LOGS="${SEED_ACCESS_LOGS:-$(env_get SEED_ACCESS_LOGS)}"
SEED_DATA="${SEED_DATA:-false}"
SEED_ACCESS_LOGS="${SEED_ACCESS_LOGS:-false}"

step "Running seed (SEED_DATA=$SEED_DATA SEED_ACCESS_LOGS=$SEED_ACCESS_LOGS)"
seed_run "$SEED_DATA" "$SEED_ACCESS_LOGS" "$(env_get SEED_USER_PASSWORD)"
green "Seed complete."
