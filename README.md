# chat-ui — a small plugin kernel with an agent, a sandbox and a web UI

Everything is a plugin. The **kernel** (`kernel/`, ~4k lines of Node) is only: the append-only session log, the event bus,
the tool dispatcher (tiers + policy + approval), the plugin loader and the HTTP/SSE API. The LLM provider, the agent loop,
approvals, the Podman sandbox, the egress allowlist, code execution, file tools with access rules (`plugins/sandbox-files`), budgets/approval modes (`plugins/guard`), notifications (`plugins/notify`) and the web UI are plugins in `plugins/`.
This repo ships core plugins only. Application plugins live in their own repos and are loaded via `pluginDirs`:
the trainer and train-ops plugins ship in the trainer repo (`harness/plugins/`), and paper discovery in the
discovery repo (its tests run against this repo: `REPO=<this repo> npm test` there).
UIs (web, Emacs) can post plugin-declared events with `POST /api/sessions/:id/events`. Process plugins with capability `llm` call models through the kernel (`llm.complete`, logged as `llm_call`).
Every plugin declares its **capabilities** (events, sessions, tools, secrets, hosts, …); the kernel checks each `k` call
against them and reports use per plugin (`GET /api/plugins/:id/capabilities`). Where a plugin runs is the operator's
explicit choice: Node plugins in-process (`inproc`, the default for this repo's `plugins/`) or in a separate plugin host
process (`host:<group>`, the default elsewhere: only declared secrets, Node permission model, egress proxy); process plugins
(any language; `sdk/python/harness_plugin.py`) get the same limits. `npm run bundle` lints Node plugins for undeclared
system access and bundles the in-process ones (`node dist-server/harness.mjs`; rebuild after moving the checkout).
The `trajectory` plugin shows any session as a timeline at `/api/trajectory/`.
**Logs:** levelled lines from the kernel and every plugin (hosted and process plugins included) go to stderr,
`harness-data/logs/harness.log` and `GET /api/logs?level=warn&scope=llm`. `HARNESS_LOG_LEVEL=debug npm start` (or kernel
config `log.level`) adds per-request detail; errors carry their full cause chain and a hint (`kernel/errors.js`).
Every environment variable the harness reads (kernel, server and plugins: `PORT`, `HOST`, `ALLOWED_HOSTS`,
`HARNESS_*`, `SANDBOX_*`, `SANDBOX_EGRESS_*`, the LLM provider variables) is listed with help text under
Settings → Environment and saved to `harness-data/harness.env`; `npm run sandbox:build` reads that file too.
Kernel ones are declared in `kernel/settings.js` (`KERNEL_ENV`), plugin ones in each `plugin.json` (`settings.env`).
Every debug line (start-up, plugin discovery and loading, each plugin's config and effective config, registrations,
host/process spawns, podman commands, net proxy, policy decisions) always goes to `harness-data/logs/kernel.log`
only, whatever the normal level (`log.kernelLevel` / `HARNESS_KERNEL_LOG_LEVEL`, `log.kernelFile: false` to turn it
off). Secret-looking config keys are masked.
Each plugin has a README with an "Interfaces" table of everything it uses or registers (a test keeps them honest).

    docs/PLUGIN_CONTRACT.md    the k.* API for in-process (Node) plugins
    docs/PLUGIN_PROTOCOL.md    JSON-lines protocol for plugins in any language (example: examples/plugins/echo-py)
    docs/EVENTS.md             the log: event kinds, forks, ephemeral events
    docs/KERNEL_HTTP_API.md    every HTTP/SSE route
    docs/UI_CONTRACT.md        what a UI must do; the ui.renderer extension point
    docs/SANDBOX_CONTRACT.md   the sandbox service + Podman/egress design and its limits

## Run

    npm install
    export AZURE_API_ENDPOINT=https://<res>.openai.azure.com AZURE_API_KEY=... AZURE_API_VERSION=2024-10-21 AZURE_API_MODEL=<deployment>
    #   or OPENAI_API_ENDPOINT / OPENAI_API_KEY / OPENAI_API_MODEL ;  optional *_API_MODELS (comma list), AZURE_ANTHROPIC_*
    npm run sandbox:build    # once: the single sandbox image (Python 3, Node 22, React/esbuild, git, curl …)
    #   low bandwidth? reuse a local image:  SANDBOX_BASE_IMAGE=localhost/some-image SANDBOX_INSTALL=none npm run sandbox:build
    #   then `npm run sandbox:check` tells you what that image is missing (details: plugins/sandbox-podman/README.md)
    npm run dev              # Vite + kernel at /api        (or: npm run build && npm start  → http://127.0.0.1:8787)

State lives in `harness-data/` (`HARNESS_HOME`): `sessions/*.jsonl` (the log — the only durable state), `blobs/`, `workspaces/`, `plugins/<id>/`.
Old browser-stored chats are offered for import on first load.

## Configuration
`harness.config.json` (copy `harness.config.example.json`): `pluginDirs` (extra plugin folders), `plugins.enabled`, `plugins.config.<id>`.
Env: `HARNESS_HOME`, `HARNESS_PLUGINS=a,b,c` (overrides `enabled`), `ALLOWED_HOSTS` (extra Host header values), `PORT`/`HOST` (`npm start`),
`SANDBOX_*` (see `plugins/sandbox-podman/README.md`), `SANDBOX_EGRESS_*` (see `plugins/sandbox-egress/README.md`).

## Security model
- **Sandbox**: rootless Podman, one container per session, read-only root, no capabilities, resource limits, workspace mounted at `/work`. The agent may run anything inside it.
- **Network**: none by default; with `sandbox-egress` the container (still `--network=none`) reaches an in-process allowlist proxy only through a per-session unix socket. The agent can *ask* for a domain (`egress_allow`, always needs your click). Anything allowlisted that accepts uploads can exfiltrate workspace data: keep the list short.
- **Approvals**: `ACT` tools (run code) ask unless you pick *Auto* or *Always allow*; `APPROVE` tools always ask, enforced in the dispatcher.
- **API**: localhost only (Host/Origin/Sec-Fetch-Site checks) plus a per-process token for writes; files from the sandbox are served with a CSP sandbox.
- Node plugins run with full privileges in the kernel process — install only plugins you trust. Process plugins get a minimal environment.

## Tests
    npm test                           # node --test tests/*.test.mjs   (uses tests/bin/podman, a stub; no containers needed)
    tests/e2e/run-ui.sh                # browser end-to-end (Playwright + Chromium), mock LLM
    REAL_PODMAN=1 npm run test:podman  # the same boundaries against real rootless Podman (isolation, timeout/stop, egress via unix socket)
    REAL_PODMAN=1 REAL_PODMAN_NET=1 npm run test:podman   # + one tiny HTTPS HEAD to pypi.org through the proxy
The stub runs commands on the host without isolation: it tests the plumbing, not the sandbox. See "Not verified" in `docs/SANDBOX_CONTRACT.md`.

## Code style
One statement per line, braces on every `if`/`for`/`while`, a doc comment on every named function and a header comment with an `Example:` in every module. `npm run format` applies prettier (JS) and black (Python); `npm run lint:style` checks all of it (formatting, comments, one statement per line).

## Configuration from the browser

⚙ **Settings** (sidebar) has a Chat tab (this browser) and edits the server configuration without touching files by hand:
- **Plugins:** enable or disable them, and edit each plugin's settings with typed forms built from the `settings` schema in its `plugin.json` (docs/PLUGIN_CONTRACT.md). Raw JSON is always available.
- **Environment:** endpoints, keys, model names and custom variables, saved to `harness-data/harness.env` (mode 0600). Values there win over the shell.
- **Restart now** restarts the kernel in the same process (`kernel/host.js`) and reloads the page.

A new plugin needs nothing but a `settings` block in its manifest to be configurable here.
