#!/usr/bin/env bash
# Verify that an image has what the sandbox plugins need.  Usage: scripts/sandbox-check.sh [image]
IMG="${1:-${SANDBOX_IMAGE:-localhost/chat-sandbox:latest}}"
fail=0
check() { # name, command
  if podman run --rm --pull=never --network=none "$IMG" sh -c "$2" >/dev/null 2>&1; then echo "  ok       $1"; else echo "  MISSING  $1"; fail=1; fi
}
echo "image: $IMG"
check "bash (bash tool)"                     'command -v bash'
check "tini (container init)"               'command -v tini'
check "sleep"                               'command -v sleep'
check "node >= 20 (js/ts, egress proxy)"   'node -e "process.exit(+process.versions.node.split(\".\")[0] >= 20 ? 0 : 1)"'
check "python3 (python tool)"               'command -v python3'
check "/opt/sandbox/bundle-react.mjs"       'test -f /opt/sandbox/bundle-react.mjs'
echo "optional (only for those languages):"
for t in "esbuild + react (react/jsx/tsx):test -d /node_modules/esbuild -a -d /node_modules/react" "tsx (ts/tsx):command -v tsx" "git:command -v git" "curl:command -v curl" "pip:command -v pip3 || python3 -m pip --version" "numpy/matplotlib:python3 -c 'import numpy, matplotlib'"; do
  n="${t%%:*}"; c="${t#*:}"
  if podman run --rm --pull=never --network=none "$IMG" sh -c "$c" >/dev/null 2>&1; then echo "  ok       $n"; else echo "  absent   $n"; fi
done
[ $fail = 0 ] && echo "required tools present" || { echo "required tools missing"; exit 1; }
