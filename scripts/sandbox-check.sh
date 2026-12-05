#!/usr/bin/env bash
# Verify that an image has what the sandbox plugins need.
#
# Usage:   scripts/sandbox-check.sh [image]
# Example: scripts/sandbox-check.sh localhost/omp:v6
#          image: localhost/omp:v6
#            ok       bash (bash tool)
#            MISSING  tini (container init)      <- set SANDBOX_INIT=podman instead of installing it
#
# Exit code 0 when every required tool is present, 1 otherwise.

IMG="${1:-${SANDBOX_IMAGE:-localhost/chat-sandbox:latest}}"
fail=0

# check <name> <command>: run the command inside the image; print ok/MISSING and remember failures.
check() {
  local name="$1"
  local command="$2"
  if podman run --rm --pull=never --network=none --entrypoint= "$IMG" sh -c "$command" >/dev/null 2>&1; then
    echo "  ok       $name"
  else
    echo "  MISSING  $name"
    fail=1
  fi
}

# optional <name> <command>: like check, but a failure only prints "absent".
optional() {
  local name="$1"
  local command="$2"
  if podman run --rm --pull=never --network=none --entrypoint= "$IMG" sh -c "$command" >/dev/null 2>&1; then
    echo "  ok       $name"
  else
    echo "  absent   $name"
  fi
}

echo "image: $IMG"
check "bash (bash tool)" 'command -v bash'
check "tini (container init; or use SANDBOX_INIT=podman)" 'command -v tini'
check "sleep" 'command -v sleep'
check "node >= 20 (js/ts tools)" 'node -e "process.exit(+process.versions.node.split(\".\")[0] >= 20 ? 0 : 1)"'
check "python3 (python tool)" 'command -v python3'
check "/opt/sandbox/bundle-react.mjs" 'test -f /opt/sandbox/bundle-react.mjs'

echo "optional (only for those languages):"
optional "esbuild + react (react/jsx/tsx)" 'test -d /node_modules/esbuild -a -d /node_modules/react'
optional "tsx (ts/tsx)" 'command -v tsx'
optional "git" 'command -v git'
optional "curl" 'command -v curl'
optional "pip" 'command -v pip3 || python3 -m pip --version'
optional "numpy/matplotlib" "python3 -c 'import numpy, matplotlib'"
optional "vim, tmux, htop (sandbox console; SANDBOX_INSTALL term)" 'command -v vim && command -v tmux && command -v htop'
optional "256 colours (sandbox console)" 'test "$(TERM=xterm-256color tput colors)" = 256'
optional "pkill (sandbox console ends a terminal's processes)" 'command -v pkill'

if [ "$fail" = 0 ]; then
  echo "required tools present"
else
  echo "required tools missing"
  exit 1
fi
