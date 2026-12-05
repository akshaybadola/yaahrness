#!/usr/bin/env bash
# Build localhost/chat-sandbox:latest.
#
# Variables:
#   SANDBOX_BASE_IMAGE  base image (default docker.io/library/node:22-bookworm-slim).
#                       A local image is used as-is: nothing is pulled.
#   SANDBOX_INSTALL     all (default) | none | comma list of apt,pip,npm,term (term: vim, tmux, htop)
#                       which package installs to run on top of the base
#   SANDBOX_IMAGE       resulting tag (default localhost/chat-sandbox:latest)
#
# Unset variables are taken from the harness env file ($HARNESS_HOME/harness.env, default
# harness-data/harness.env; edited in the web UI under Settings → Config → Sandbox).
#
# Example (reuse an image you already have, install nothing, no downloads):
#   SANDBOX_BASE_IMAGE=localhost/omp:v6 SANDBOX_INSTALL=none npm run sandbox:build

set -euo pipefail
cd "$(dirname "$0")/.."

# fromEnvFile <name>: the variable's value in the harness env file ('' when absent).
ENV_FILE="${HARNESS_HOME:-harness-data}/harness.env"
fromEnvFile() {
  [[ -f "$ENV_FILE" ]] || return 0
  local line
  line=$(grep -E "^$1=" "$ENV_FILE" | tail -n 1) || return 0
  line="${line#*=}"
  # JSON-quoted values ("…") as written by the web UI
  if [[ "$line" == \"*\" ]]; then
    line=$(node -e 'process.stdout.write(JSON.parse(process.argv[1]))' "$line")
  fi
  printf '%s' "$line"
}
for v in SANDBOX_BASE_IMAGE SANDBOX_INSTALL SANDBOX_IMAGE; do
  if [[ -z "${!v:-}" ]]; then
    val=$(fromEnvFile "$v")
    if [[ -n "$val" ]]; then
      export "$v=$val"
    fi
  fi
done

BASE="${SANDBOX_BASE_IMAGE:-docker.io/library/node:22-bookworm-slim}"
INSTALL="${SANDBOX_INSTALL:-all}"
TAG="${SANDBOX_IMAGE:-localhost/chat-sandbox:latest}"

# flag <name>: print 1 when SANDBOX_INSTALL asks for that installer ("all" or a list containing it).
flag() {
  case ",$INSTALL," in
    *,all,* | *,"$1",*) echo 1 ;;
    *) echo 0 ;;
  esac
}

# A local image must never be pulled.
PULL=()
if [[ "$BASE" == localhost/* ]] || podman image exists "$BASE" 2>/dev/null; then
  PULL=(--pull=never)
fi

podman build "${PULL[@]}" \
  --build-arg "BASE_IMAGE=$BASE" \
  --build-arg "INSTALL_APT=$(flag apt)" \
  --build-arg "INSTALL_PIP=$(flag pip)" \
  --build-arg "INSTALL_NPM=$(flag npm)" \
  --build-arg "INSTALL_TERM=$(flag term)" \
  -t "$TAG" \
  sandbox/images/sandbox

bash scripts/sandbox-check.sh "$TAG"
