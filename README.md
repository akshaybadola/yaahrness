# yaahrness — yet another agent harness

A small plugin kernel with an LLM agent, a Podman sandbox and a web UI. **Everything is a plugin.**
The **kernel** (`kernel/`, ~5.7k lines of Node) is only: the append-only session log, the event bus, the tool
dispatcher (tiers + policies + approval), the plugin loader and the HTTP/SSE API.

Core plugins (`plugins/`):

| plugin | what it does |
|---|---|
| `llm` | model providers (Azure OpenAI, OpenAI, Anthropic, Gemini, named OpenAI-compatible endpoints); every call logged as `llm_call` |
| `agent-loop` | the agent: system prompt from plugin context blocks, tool loop, queued/steering messages, send-now, per-session settings and **per-session plugin and toolset switches**, **modes** (router, header chip, `switch_mode`, Agent view) |
| `approvals` | asks before `ACT` tools (Ask / Auto / Always allow), always before `APPROVE` tools |
| `sandbox-podman` | the `sandbox` service: rootless Podman, one container per chat, persistent workspace, read-only **data folders** per chat |
| `sandbox-egress` | per-chat domain allowlist proxy (the agent can only *ask* for a domain) |
| `code-exec` | `bash` / `run_code` in the sandbox |
| `sandbox-files` | `fs_*` file tools with access rules and undo |
| `sandbox-git` | git repos in and out of the sandbox: import a branch, export the agent's work as a reviewed bundle/patch, you apply it as a new branch |
| `guard` | budgets and approval modes |
| `notify` | notifications and questions to the user |
| `scheduler` | jobs in a chat at a set time, after a delay or repeatedly (every N, cron): a prompt, a wake, a tool call or a plugin action; `/schedule`, `schedule_create` (always asks); missed runs, archived and deleted chats handled and logged; jobs carry no permissions of their own (off by default) |
| `trajectory` | any session as a timeline at `/api/trajectory/` |
| `ui-web` | the React web UI (chats, archive, side panels, settings) |

Application plugins live in their own repos and are loaded via `pluginDirs` (e.g. the trainer and train-ops plugins
in the trainer repo's `harness/plugins/`, paper discovery in the discovery repo, whose tests run against this repo:
`REPO=<this repo> npm test` there). Design principles, status and the changelog: `DESIGN.md`. Planned work and open questions: `PLAN.md`. Security model: `docs/SECURITY.md`.

UIs (web, Emacs) can post plugin-declared events with `POST /api/sessions/:id/events`. Process plugins with capability `llm` call models through the kernel (`llm.complete`, logged as `llm_call`).
Every plugin declares its **capabilities** (events, sessions, tools, secrets, hosts, …); the kernel checks each `k` call
against them and reports use per plugin (`GET /api/plugins/:id/capabilities`). Where a plugin runs is the operator's
explicit choice: Node plugins in-process (`inproc`, the default for this repo's `plugins/`) or in a separate plugin host
process (`host:<group>`, the default elsewhere: only declared secrets, Node permission model, egress proxy); process plugins
(any language; `sdk/python/harness_plugin.py`) get the same limits. `npm run bundle` lints Node plugins for undeclared
system access and bundles the in-process ones (`node dist-server/harness.mjs`; rebuild after moving the checkout).
**Logs:** levelled lines from the kernel and every plugin (hosted and process plugins included) go to stdout
(`log.console`: `"stdout"`, `"stderr"` or `false`), `harness-data/logs/harness.log` and
`GET /api/logs?level=warn&scope=llm`. `error`: something configured failed (a plugin that did not load, a broken
manifest, an enabled plugin that does not exist); `warn`: works, but not as configured, or something was skipped or
refused (a folder in a plugin dir without plugin.json, an unapproved mount, an egress refusal); `info`: start-up
summary, each plugin loaded, config changes, runs. `HARNESS_LOG_LEVEL=debug npm start` (or kernel
config `log.level`) adds per-request detail; errors carry their full cause chain and a hint (`kernel/errors.js`).
Every setting the harness reads (kernel, server and plugins, API keys included) is an option with one place in
`harness.config.yaml` and a shell variable that overrides it (`PORT`, `HOST`, `ALLOWED_HOSTS`, `HARNESS_*`,
`SANDBOX_*`, `SANDBOX_EGRESS_*`, the LLM provider variables): built-in default < config file < shell. They are listed
with help text under Settings and in `harness.config.example.yaml`; `npm run sandbox:build` reads them too
(`npm run config:get NAME`). Not every option has a shell variable; Settings shows under each option where the file
holds it and its variable, if any. Kernel ones are declared in `kernel/settings.ts` (`KERNEL_ENV`,
`KERNEL_FILE_OPTIONS`), plugin ones in each `plugin.json` (`settings.fields`, with `env` for a shell variable;
`settings.env` only for variables a process must find in its environment). `tests/options-coverage.test.mjs` checks
that every option is in the example file and shown exactly once in Settings.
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
    docs/MANAGED_MODE.md          a login gateway with one kernel per user (phases 1-5 built)

## Run

    npm install
    export AZURE_API_ENDPOINT=https://<res>.openai.azure.com AZURE_API_KEY=... AZURE_API_VERSION=2024-10-21 AZURE_API_MODEL=<deployment>
    #   or OPENAI_API_ENDPOINT / OPENAI_API_KEY / OPENAI_API_MODEL ;  optional *_API_MODELS (comma list), AZURE_ANTHROPIC_*
    npm run sandbox:build    # once: the single sandbox image (Python 3, Node 22, React/esbuild, git, curl …)
    #   low bandwidth? reuse a local image:  SANDBOX_BASE_IMAGE=localhost/some-image SANDBOX_INSTALL=none npm run sandbox:build
    #   then `npm run sandbox:check` tells you what that image is missing (details: plugins/sandbox-podman/README.md)
    npm run dev              # Vite + kernel at /api        (or: npm run build && npm start  → http://127.0.0.1:8787)
    #   open the one-time login link it prints (…/api/login?code=…); later: npm run login [-- --port 5173 --host localhost]

State lives in `harness-data/` (`HARNESS_HOME`): `sessions/*.jsonl` (the log — the only durable state), `sessions/archive/*.jsonl` (archived chats: not loaded or listed; restore from the sidebar's Archived section or move the file back while the kernel is stopped), `blobs/`, `workspaces/`, `plugins/<id>/`, `api-token` (0600; delete it and restart to sign every browser out).
Deleting a chat deletes its log and workspace; archiving keeps both (the container is stopped).
Old browser-stored chats are offered for import on first load.

### Several users (gateway)

For family and friends on one machine, a gateway signs users in and runs one kernel per user, in
managed mode with a config generated from their profile: plugins, sandboxes, limits, option
values, and shares of your llama.cpp and s2cache with quotas; users may keep their own provider
keys, endpoints and s2cache on the gateway's My keys pages, which it calls for them (docs/MANAGED_MODE.md;
phases 1 to 5 are built, not for the internet before phase 6):

```bash
npm run gateway -- init && npm run gateway -- user add alice --profile chat   # prints alice's key
npm run gateway -- serve                                                    # http://localhost:8443
npm run gateway -- backup /mnt/usb/gw.tar.gz.age --age-recipient age1…        # then: restore <file> --check
```

## Configuration
One file holds everything: `harness.config.yaml` (mode 0600: it holds API keys; the server tightens it at start).
`harness.config.example.yaml` lists every option with its help, default and shell variable; copy what you need.
`pluginDirs` (extra plugin folders), `plugins.enabled`, `plugins.config.<id>` (each plugin's settings; llm's
endpoints and keys are `plugins.config.llm.providers.<azure|openai|gemini|anthropic>`; more under `plugins.config.llm.instances`), `server` (`port`, `host`,
`allowedHosts`), `log`, and `env:` (variables exported to the kernel's environment, e.g. a process plugin's cloud
credentials). A shell variable overrides the option it names (`SANDBOX_MEMORY=8g npm start`); an empty one counts as
unset. Coming from an older harness: `npm run config:migrate` (`-- --dry-run` first) moves `harness-data/harness.env`,
`harness-data/sandbox.env` and `harness.config.json` (still read, deprecated) into the YAML. As JSON, e.g.
```json
{ "plugins": { "enabled": ["llm", "agent-loop", "approvals", "sandbox-egress", "sandbox-podman", "code-exec", "sandbox-files", "sandbox-git", "ui-web"],
               "config": { "sandbox-podman": { "mountRoots": [{ "name": "data", "path": "/mnt/data" }] },
                           "sandbox-git":    { "roots":      [{ "name": "src",  "path": "~/src" }] } } } }
```
Where plugins run (read-only in Settings → Plugins; edit the file): `plugins.trusted` (folders whose plugins run
in-process with full kernel privileges; default `["plugins"]`, the harness's own), `plugins.runtime.<id>`
(`"inproc"` or `"host:<group>"`, overrides `trusted`), `plugins.confine` (bwrap for process plugins and plugin hosts: `mode`
`auto`/`bwrap`/`none`, `ro`, per-plugin `plugins`, `python` (mount a Python plugin's import folders, default on); `docs/SECURITY.md`). Node plugins outside the trusted folders run in
their own plugin host; process plugins run as their own process.
Shell only: `HARNESS_HOME` (data folder), `HARNESS_CONFIG` (the config file), `HARNESS_PLUGINS=a,b,c` (overrides
`enabled`), `HARNESS_SOCKET` (or `node kernel/serve.ts --socket <path>`: a 0600 unix socket instead of TCP, for the
multi-user gateway in `docs/MANAGED_MODE.md`; with `managed: true` in the config a kernel serves one user behind it). Overrides: `PORT`/`HOST`/`ALLOWED_HOSTS` (`server.*`), `SANDBOX_*` (see `plugins/sandbox-podman/README.md`),
`SANDBOX_EGRESS_*` (see `plugins/sandbox-egress/README.md`), `AZURE_*`/`OPENAI_*`/`GEMINI_*`/`ANTHROPIC_*` (see `plugins/llm/README.md`).

## Security model
- **Sandbox**: rootless Podman, one container per session, read-only root, no capabilities, resource limits, workspace mounted at `/work`. The agent may run anything inside it.
- **Host files**: nothing from the host is visible unless you allow it: read-only data folders only under `mountRoots` (sandbox-podman), git repos only under `roots` (sandbox-git), imported as a fresh single-branch clone without host config or hooks. Agent work comes back only as a bundle you apply yourself, as a new branch.
- **Network**: none by default; with `sandbox-egress` the container (still `--network=none`) reaches an in-process allowlist proxy only through a per-session unix socket. The agent can *ask* for a domain (`egress_allow`, always needs your click). Anything allowlisted that accepts uploads can exfiltrate workspace data: keep the list short.
- **Approvals**: `ACT` tools (run code) ask unless you pick *Auto* or *Always allow*; `APPROVE` tools always ask, enforced in the dispatcher.
- **API**: localhost only (Host/Origin/Sec-Fetch-Site checks) plus a token for every route, reads included. The token stays in `<home>/api-token` (0600) and is never served: the browser signs in once through the one-time link printed at start (`npm run login` prints a new one) and keeps an HttpOnly cookie. Settings that pick programs (`PATH`, `LD_*`, `*_PROXY`, `SANDBOX_RUN_ARGS`, sandbox-podman `runArgs`, …) are edited in the config file only. Files from the sandbox are served with a CSP sandbox.
- **Plugins**: those in `plugins.trusted` folders (default: the harness's own `plugins/`) run in the kernel with full privileges; other Node plugins run in a plugin host (under bwrap, with Node's permission model inside), process plugins under bwrap with only the folders you approve. Only the kernel writes approvals; plugins cannot pick another actor or write user input unless declared (and, out of process, granted by you). Every plugin's browser code shares the page's sign-in. Details and gaps: `docs/SECURITY.md`.

## Tests
    npm test                           # node --test tests/*.test.mjs   (uses tests/bin/podman, a stub; no containers needed)
    bash tests/e2e/config-ui.sh        # browser check of the settings editor (Playwright + Chromium, throwaway root)
    REAL_PODMAN=1 npm run test:podman  # the same boundaries against real rootless Podman (isolation, timeout/stop, egress via unix socket)
    REAL_PODMAN=1 REAL_PODMAN_NET=1 npm run test:podman   # + one tiny HTTPS HEAD to pypi.org through the proxy
The stub runs commands on the host without isolation: it tests the plumbing, not the sandbox. See "Not verified" in `docs/SANDBOX_CONTRACT.md`.

## Code style
One statement per line, braces on every `if`/`for`/`while`, a doc comment on every named function and a header comment with an `Example:` in every module. `npm run format` applies prettier (JavaScript and TypeScript) and black (Python); `npm run lint:style` checks all of it (formatting, comments, one statement per line; TypeScript files after `tests/ts-erase.mjs` blanks their types, keeping lines and columns).

## Using the web UI
- **Chats** (left sidebar): ✎ rename, ⤓ archive, ✕ delete; **Archived** (below the list) restores or deletes archived chats. Runs live on the server, so switching chats never stops one.
- **Sending**: Enter sends; while the agent works it queues (read after the current tool step). **Ctrl/Cmd+Enter** (or ⚡ on a queued message) stops the current step and sends now.
- **Plugins** (sidebar): per-chat checkboxes for plugins that add tools or system-prompt text; unchecked ones leave the model's context from the next call.
- **Side pane**: files and PDFs opened from the chat, and plugin panels such as "Data & repos" (read-only data folders, git import/export). **Trajectories** (sidebar link) shows the chat as a timeline.
- The chat follows new output until you scroll up; **↓** jumps back to the newest message.

## Configuration from the browser

⚙ **Settings** (sidebar) edits the configuration without touching files by hand. Two tabs:
- **Config:** sections on the left (General, Server, Kernel, Provider, Sandbox, Security, plus any a plugin declares), options on the right in groups (a plugin's `group` names, such as discovery's s2cache and s2refresh; click a group's title to fold it, or use Fold all / Unfold all; the choice is remembered in this browser, and a group with an error stays open). A plugin that names a section (llm → Provider, sandbox-podman and sandbox-egress → Sandbox) has *all* its options there; its Plugins card links to it. Under each option: where the config file holds it (`plugins.config.sandbox-podman.timeoutMs`) and the shell variable that overrides it (`shell: SANDBOX_TIMEOUT_MS`, with its value when set, and the unit when it differs, e.g. `SANDBOX_IDLE_MIN (minutes)`), or "no shell variable". Each shows where its value comes from: **shell** (wins; read-only here), **config file** or **default**, and how a change applies (**live**, **sandbox restart**, else a kernel restart). Security shows the options that decide what code runs (`plugins.trusted`, `plugins.confine.*`, `capabilities.*`, …) read-only: edit the file. General holds the config file location (editable; a change takes effect after a restart, optionally copying the current file; the shell's `HARNESS_CONFIG` wins), old files the harness no longer reads, the plugins on in new chats (agent-loop `sessionPlugins`; applied at once, pinned per chat on its first run) and custom variables (`env:`); Provider also holds this browser's provider, system prompt and temperature. Edits in all sections are saved together, into the config file. Secret values are shown masked.
- **Plugins:** enable or disable them, and edit the settings of plugins without a Config section with typed forms built from the `settings` schema in its `plugin.json` (docs/PLUGIN_CONTRACT.md), with the same place / shell line under each field. Raw JSON is always available.
- **Restart now** restarts the kernel in the same process (`kernel/host.ts`) and reloads the page.

A new plugin needs nothing but a `settings` block in its manifest to be configurable here.
