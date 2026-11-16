#!/usr/bin/env bash
# Browser end-to-end: real `vite preview` (kernel + all plugins) + mock LLM + stub podman + Playwright (Python).
# Usage (from project root): bash tests/e2e/run-ui.sh      Needs: npm i; pip install playwright; a Chromium/Chrome
#   CHROME=/usr/bin/google-chrome (optional; otherwise Playwright's own Chromium)  SHOTS=dir for screenshots
set -euo pipefail
ROOT="$(pwd)"; HERE="$(cd "$(dirname "$0")" && pwd)"; TMP="$(mktemp -d)"
export REPO="$ROOT" STUB_DIR="$TMP/stub" MOCK_LOG="$TMP/llm.log" SHOTS="${SHOTS:-$TMP}" UI_PORT="${UI_PORT:-4182}"
export HARNESS_HOME="$ROOT/.test-home" SANDBOX_DIR="$ROOT/.test-workspaces"   # inside the project so the host-running stub can resolve `react`
rm -rf "$HARNESS_HOME" "$SANDBOX_DIR"
npx vite build >/dev/null
node "$HERE/mock-llm.mjs" & MOCK=$!
AZURE_API_ENDPOINT=http://localhost:9916 AZURE_API_KEY=k AZURE_API_VERSION=v AZURE_API_MODEL=gpt-x \
SANDBOX_PODMAN="$HERE/../bin/podman" SANDBOX_NETWORK=none \
node "$ROOT/node_modules/vite/bin/vite.js" preview --strictPort --port "$UI_PORT" >"$TMP/vite.log" 2>&1 & VITE=$!
trap 'kill $MOCK $VITE 2>/dev/null || true; rm -rf "$HARNESS_HOME" "$SANDBOX_DIR"' EXIT
sleep 4
python3 "$HERE/ui.py"
echo "screenshots in $SHOTS"
