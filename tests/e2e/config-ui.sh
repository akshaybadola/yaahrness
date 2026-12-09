#!/usr/bin/env bash
# Browser check of the Configuration editor against a kernel in a throwaway root (so it never
# writes the project's config file; a JSON one here: the deprecated format still loads).
#
# Example:
#   bash tests/e2e/config-ui.sh
set -euo pipefail
ROOT="$(pwd)"
HERE="$(cd "$(dirname "$0")" && pwd)"
TMP="$(mktemp -d)"
export CONFIG_ROOT="$TMP/root" UI_PORT="${UI_PORT:-4183}" SHOTS="${SHOTS:-$TMP}"
mkdir -p "$CONFIG_ROOT"
cat >"$CONFIG_ROOT/harness.config.json" <<JSON
{ "pluginDirs": ["$ROOT/plugins", "$ROOT/tests/fixtures/plugins"],
  "plugins": { "trusted": ["$ROOT/plugins"], "enabled": ["ui-web", "user-kinds"], "config": { "settings-demo": { "keep": "me" } } } }
JSON
npx vite build >/dev/null
(cd "$CONFIG_ROOT" && PORT="$UI_PORT" exec node "$ROOT/kernel/serve.ts" >"$TMP/serve.log" 2>&1) & SERVE=$!
trap 'kill $SERVE 2>/dev/null || true' EXIT
sleep 2
python3 "$HERE/config_ui.py"
echo "screenshots in $SHOTS"
