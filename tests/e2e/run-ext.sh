#!/usr/bin/env bash
# Browser smoke test of the UI extension features (tests/e2e/ext_smoke.py): vite preview + mock LLM + podman stub.
# Usage (from project root): bash tests/e2e/run-ext.sh     Needs: npm i; pip install playwright; Chromium
set -euo pipefail
ROOT="$(pwd)"
HERE="$(cd "$(dirname "$0")" && pwd)"
TMP="$(mktemp -d)"
export REPO="$ROOT" STUB_DIR="$TMP/stub" MOCK_LOG="$TMP/llm.log" SHOTS="${SHOTS:-$TMP}" UI_PORT="${UI_PORT:-4183}"
export HARNESS_HOME="$TMP/home" SANDBOX_DIR="$ROOT/.test-workspaces-ext" MOCK_PORT=9917
CFG="$ROOT/harness.config.json"
[ -e "$CFG" ] && { echo "harness.config.json exists; refusing to overwrite it"; exit 2; }
cat >"$CFG" <<'JSON'
{"pluginDirs": ["examples/plugins"], "plugins": {"enabled": ["llm", "agent-loop", "approvals", "sandbox-podman", "code-exec", "sandbox-files", "notify", "scratchpad", "ui-web"]}}
JSON
npx vite build >/dev/null
node "$HERE/mock-llm.mjs" & MOCK=$!
AZURE_API_ENDPOINT=http://localhost:$MOCK_PORT AZURE_API_KEY=k AZURE_API_VERSION=v AZURE_API_MODEL=gpt-x \
SANDBOX_PODMAN="$HERE/../bin/podman" SANDBOX_NETWORK=none \
node "$ROOT/node_modules/vite/bin/vite.js" preview --strictPort --port "$UI_PORT" >"$TMP/vite.log" 2>&1 & VITE=$!
trap 'kill $MOCK $VITE 2>/dev/null || true; rm -f "$CFG"; rm -rf "$SANDBOX_DIR"' EXIT
sleep 4
python3 "$HERE/ext_smoke.py"
echo "screenshots in $SHOTS"
