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
# Unset variables are taken from the config file (harness.config.yaml: sandbox-podman's
# build.baseImage, build.install and image; edited in the web UI under Settings).
#
# Example (reuse an image you already have, install nothing, no downloads):
#   SANDBOX_BASE_IMAGE=localhost/omp:v6 SANDBOX_INSTALL=none npm run sandbox:build

set -euo pipefail
cd "$(dirname "$0")/.."

# the shell wins; else the config file, else the declared default (scripts/config-get.mjs)
mapfile -t from_config < <(node scripts/config-get.mjs SANDBOX_BASE_IMAGE SANDBOX_INSTALL SANDBOX_IMAGE)
SANDBOX_BASE_IMAGE="${from_config[0]}"
SANDBOX_INSTALL="${from_config[1]}"
SANDBOX_IMAGE="${from_config[2]}"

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
