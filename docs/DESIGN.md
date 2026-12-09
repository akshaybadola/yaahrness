# Harness: Design and Status

Dec 4, 2026 · Joe

The harness is a small general-purpose agent platform: a Node kernel plus plugins. Applications are plugins built on it and live outside this repo; training ops, the first one, is documented in the trainer repo (`docs/OPS_PLAN.md`). This file describes the harness as it is in the code, at the level of goals, design and status. The contracts are the reference for details:

- `docs/PLUGIN_CONTRACT.md`: the `k` API for Node plugins
- `docs/PLUGIN_PROTOCOL.md`: process plugins (JSON-RPC over stdio)
- `docs/SANDBOX_CONTRACT.md`: the sandbox service
- `docs/EVENTS.md`: event kinds and payloads
- `docs/SECURITY.md`: what each boundary protects and what it does not

What is planned next, and the open questions, are in `PLAN.md`; this file describes what exists.

## Goal and principles

The harness gives any agent application a log, tools with permission tiers, an agent loop, LLM access, a sandbox and a UI. It knows nothing about any one application. It replaces DeepSeek Harness for our use: the same core ideas, with a small kernel and plugins instead of a large monorepo.

- **The log is the only durable state.** One append-only JSONL file per session. Context, replay, forking, audit and every UI are reads of it.
- **Model-visible means logged.** The model's context is rebuilt from the log alone (system prompt, injects, tool results). A property test checks every request sent.
- **Safety lives in code, not prompts.** Tiers, approvals and policies are enforced in the dispatcher. A plugin cannot lower a tool's tier or skip the dispatcher.
- **Everything except the kernel is a plugin**, including the agent loop, the LLM access, the sandbox and the UI. A plugin touches the system only through the kernel API object `k` or the process protocol.
- **Where a plugin lives follows what it needs.** A plugin that can do without the `k` API (tools, context, events over the process protocol) runs as a process plugin, in Node or any other runtime, in its own repo. A plugin that needs `k` (lifecycle hooks, policies, event subscriptions, dispatching tools, other plugins' services) is a core plugin: it ships in the harness's `plugins/` and runs in-process. Core plugins are still written async-safe (every `k` call awaited), so they also load in a plugin host.
- **Plugins depend on services, not on each other.** Services are versioned like packages.
- **Small dependencies.** Node stdlib for the kernel (plus `semver`), stdlib Python for process plugins, and only what each plugin needs.

## Architecture

```mermaid
flowchart LR
  subgraph Clients["UIs (HTTP/SSE API)"]
    web[ui-web]
    emacs[Emacs client]
    traj[trajectory viewer]
  end
  subgraph Kernel["Kernel (kernel/)"]
    log[(Session log<br/>JSONL + blobs)]
    bus[Event bus]
    disp[Tool dispatcher<br/>tiers, policies, approvals]
    loader[Plugin loader]
    api[HTTP/SSE API<br/>guard + token]
  end
  subgraph Inproc["Node plugins: in-process / plugin hosts (k API)"]
    llm[llm]
    loop[agent-loop]
    pol[approvals, guard]
    notify[notify]
    sched[scheduler]
    sbx[sandbox-podman<br/>sandbox-egress]
  end
  subgraph Proc["Process plugins (JSON-RPC over stdio)"]
    app[application plugins<br/>e.g. trainer]
  end
  Clients <--> api
  api --- log
  disp --> log
  bus --> Inproc
  Inproc <--> disp
  Proc <--> disp
  loader --> Inproc
  loader --> Proc
  sbx --> pod[(Podman container<br/>per session)]
  app --> ext[(external service<br/>e.g. training VM)]
  llm --> prov[(LLM providers)]
```

The kernel is the only fixed part. Node plugins reach it through `k`, process plugins through JSON lines, and every UI through the same HTTP/SSE API. Sandboxes and application backends (for example the training VM) sit behind plugins: the kernel never touches either directly.

## Kernel

The kernel is 3,333 lines of Node in `kernel/`. It does five things and nothing else:

1. **Session log:** append-only JSONL plus a content-addressed blob store.
2. **Event bus:** persisted events go to subscribers after the fsync; ephemeral events go to SSE clients only.
3. **Tool dispatcher:** the single choke point for every tool call, from an agent or a plugin.
4. **Plugin loader:** discovery, dependency resolution, load order, rollback on failure.
5. **HTTP/SSE API:** behind a localhost guard and a token (header, or the browser's sign-in cookie; kernel/auth.js).

| Module | Lines | Role |
| --- | --- | --- |
| `routes.ts` | 609 | Core HTTP routes: sessions, events, stream, approvals, blobs, contributions, config |
| `index.ts` | 490 | Kernel object, the `k` API given to plugins, start/stop, crash recovery |
| `log.ts` | 381 | `SessionStore` (sessions, forks, append with fsync), `Blobs` |
| `settings.ts` | 360 | Settings field schemas, validation, the kernel's own options (`KERNEL_ENV`), where the config file is |
| `options.ts` | 380 | One place per option in the config file, shell overrides, the `env:` section, masking secrets in the config view |
| `tools.ts` | 303 | Tool registry and dispatcher: validation, policy chain, approvals, truncation into blobs |
| `plugins.ts` | 265 | Discovery, ordering and loading of Node and process plugins |
| `procplugin.ts` | 257 | JSON-lines bridge for process plugins |
| `deps.ts` | 244 | Versioned service dependencies (semver), enable/disable plans |
| `util.ts` | 151 | Env access, JSON over HTTP, path checks, a small argument validator |
| `host.ts` | 93 | Owns the running kernel; restarts it in-process after config changes |
| `guard.ts` | 60 | Host, Origin and Sec-Fetch-Site checks |
| `auth.ts` | 190 | token file, one-time login codes, sign-in cookie, constant-time comparison |
| `router.ts` | 57 | Route compilation and the per-plugin contributions record |
| `serve.ts` | 51 | Standalone server: `/api` plus any root handler a plugin mounted |

On start the kernel recovers interrupted sessions: every `tool_call` left without a result gets an `interrupted` `tool_result`.

## Plugins and dependencies

A plugin is a folder with `plugin.json` and an entry point. The kernel never imports a plugin's internals. Two runtimes:

|  | Node, `inproc` | Node, `host:<group>` | Process plugin |
| --- | --- | --- | --- |
| Runs | In the kernel process, full privileges | A plugin host: a separate Node process shared by its group | Child process, any language |
| Default for | Node plugins in the harness's own `plugins/` folder (`plugins.trusted`) | Node plugins anywhere else (`host:<id>`) | `runtime: "process"` manifests |
| Talks through | The `k` object passed to `setup(k)` | The same `k` shape, every call an RPC over the Node IPC channel (async) | JSON-RPC lines over stdio (protocol v2: named methods, generic `k.call`, `service.call`, function handles); Python helper `sdk/python/harness_plugin.py` |
| Can register | Tools, policies, services, HTTP routes, context, subscriptions, UI contributions, lifecycle hooks, settings | Same, with plain-data callbacks (buffered HTTP, no streaming, no `onEphemeral`/`mountRoot`) | Same through `k.call` |
| Limits | Capability checks only (accountability, not security) | Env limited to declared secrets; Node `--permission` (read plugin folders and `node_modules`, write data dirs, no child processes unless `exec`; a seat belt, not a sandbox); HTTP through the egress proxy | Env limited to declared secrets; bwrap when available (`plugins.confine`): only its folders, data dir and declared `fs`/`mounts`, no network unless it declares `net`; unconfined it can read anything the kernel's user can. HTTP through the egress proxy |
| Cannot | Lower a tool's tier, skip the dispatcher, rewrite past log lines | Same | Same |

**Dependencies.** Plugins depend on services, not on each other, and services are versioned like packages:

- `provides: {"sandbox": "1.0.0"}`: the service's contract version, independent of the plugin's own version.
- `requires: {"llm": "^1.0.0"}`: must be provided by another enabled plugin, in range, or this plugin fails to load.
- `optional: {"egress": "^1.0.0"}`: loaded first if present; out of range fails.
- `engines: {"harness": ">=0.1.0"}`: matched against the kernel version.

Load order is a topological sort over these. Two enabled plugins providing one service is an error. A failing plugin is rolled back (its tools, routes, policies and subscriptions removed) and reported with its error, and its dependents fail with it. The config editor plans cascades: enabling a plugin offers its providers, disabling one offers its dependents (`GET /config/plan`).

**Capabilities.** Each `plugin.json` declares what the plugin uses: event kinds it appends, subscribes to, emits or accepts from UIs; session read/create/fork; tools it registers or dispatches; policy, context, HTTP routes, assets, contributions, lifecycle hooks; `secrets` (env names), `net` (hosts), `fs` (extra folders), `llm`, `exec`. Services stay in `requires`/`optional`/`provides`. Every `k` call is checked against the declaration and counted per plugin; `GET /api/plugins/:id/capabilities` shows declared, used, denied and unused. Undeclared use throws (`capabilities.mode: "enforce"`, default) or is only recorded (`"warn"`); a plugin without a declaration fails to load (`undeclared: "deny"`, default) unless set to `"warn"` or `"allow"`. Operators extend a declaration without editing the plugin through `plugins.grants.<id>`. All core plugins, `trainer` and `train-ops` declare theirs.

**Where a plugin runs** is the operator's explicit choice (`plugins.runtime`, `plugins.trusted`). Out-of-process plugins reach the network through a kernel egress proxy that admits only declared hosts (private addresses only when named literally, e.g. an SSM port-forward on `127.0.0.1`); standard clients honour it, but without a network namespace it is not a sandbox. `npm run bundle` lints Node plugins for undeclared environment, process or network access and bundles the in-process ones into one module.

**Accountability.** Besides the capability report, everything a plugin registers is shown in `GET /hello` (`plugins[].contributions`, `mode`, `confinement`). Every plugin README lists its interfaces, and the docs test fails when a plugin registers something its README does not mention.

Contracts in the repo: `docs/PLUGIN_CONTRACT.md` (the `k` API), `docs/PLUGIN_PROTOCOL.md` (process plugins), `docs/SANDBOX_CONTRACT.md` (the `sandbox` service), `docs/SECURITY.md` (what each boundary does and does not protect).

## Event log and trajectories

One session is one file, `harness-data/sessions/<id>.jsonl`, and that file is the trajectory. Each line is `{seq, ts, session, kind, payload, parent, actor, v}`. Writes are single lines with flush and fsync and are never rewritten; a torn last line after a crash is ignored.

- **Kinds are open** (`^[a-z][\w.:-]*$`). Core kinds: `session`, `meta`, `system`, `tools`, `request`, `user`, `assistant`, `tool_call`, `approval_request`, `approval`, `tool_result`, `llm_call`, `inject`, `notify`, `note`, `error`. Plugins namespace their own (`x.egress`, `trainer.event`).
- **Reproducible requests.** Every model call is preceded by a `request` event, and a `tools` event whenever the tool definitions change. `rebuildRequest(log, seq)` returns exactly the messages, tools and parameters sent; a property test checks this for every request.
- **Large outputs** go to `blobs/<sha256>`. Tool results keep 16,000 characters inline plus a `full_ref`.
- **Forks.** `fork(session, atSeq)` writes a new file whose header names the parent and the seq; nothing is copied. The sandbox workspace is copied at fork time.
- **Ephemeral events** (`delta`, `progress`, `run`, plugin-defined) reach SSE clients only and never enter the model's context.
- **UI-posted events.** A plugin can accept a kind `<plugin>.<name>` (`k.events.acceptUser`), which UIs then append with `POST /sessions/:id/events` as actor `user`.

The event list and payloads are in `docs/EVENTS.md`.

## Tool dispatch, tiers and policies

Every tool call, from the agent loop or from a plugin (`k.tools.dispatch`), takes the same logged path:

1. `tool_call` is logged.
2. Arguments are validated against the tool's JSON schema.
3. The policy chain runs. Each policy returns nothing, `{allow}`, `{deny}` or `{approve}`; any deny wins, then any approve; a throwing policy denies.
4. Approval, if needed: `approval_request` is logged, a human answers with `POST /approvals/:callId`, `approval` is logged.
5. The tool runs; its result is logged as exactly one `tool_result`.

Tier rules are enforced in the dispatcher, and no plugin can opt out:

| Tier | Runs when |
| --- | --- |
| READ | No policy denies |
| ACT | Some policy allows and none denies or asks. With no allowing policy it waits for approval (fails closed). |
| APPROVE | Always after a human approves, whatever the policies say |

Shipped policies: `approvals` (per-session tools mode: off, ask, auto, plus per-session "always allow" for one tool or "allow all" for every ACT tool of one plugin, kept as approval events) and `guard` (daily budgets and per-plugin approval modes; approvals abstains for tools guard covers; guard reads the same per-session grants, so they beat always\_ask). APPROVE tools always ask.

## UIs are clients

The kernel exposes an HTTP/SSE API, and any UI renders it. The web UI (`ui-web`) is just one plugin that uses this API. It has no private access to the kernel, so disabling it leaves the API working. An Emacs client already posts events, and a terminal UI, a mobile app or a chat bot could replace the web UI by making the same calls (`docs/UI_CONTRACT.md`):

1. Sign in (one-time login link → cookie; scripts: `x-harness-token`), then `GET /hello` for the plugin and tool lists; `GET /sessions`.
2. `GET /sessions/:id/events`, then `GET /sessions/:id/stream?since=<seq>` (SSE, resumable with `Last-Event-ID`); fold events into messages.
3. Send with `POST /agent-loop/sessions/:id/message`, stop with `.../stop`, answer approvals with `POST /approvals/:callId`.
4. UI settings (provider, model, effort, tools mode) travel with each message and are recorded on the `user` event.

Plugins extend a UI without changing it: `k.contribute('ui.renderer', {kind, module})` plus `k.assets(dir)` serves a plain ES module that draws events of that kind (`sandbox-egress` draws `x.egress`).

**API security.** Every route needs the token, reads included, except `GET /hello` (says only whether the caller is signed in) and `GET /login`. The token lives in `<home>/api-token` and is never served: browsers sign in with the one-time link printed at start and keep an HttpOnly, SameSite=Strict cookie (writes also send `x-harness-request: 1`); scripts send `x-harness-token`. Every request first passes the guard: the `Host` header must be local (or listed in `ALLOWED_HOSTS`), `Origin` must match it, and `Sec-Fetch-Site: cross-site` is refused. The full route list is in `docs/KERNEL_HTTP_API.md`.

## Configuration

Every plugin is configurable from any UI through a typed `settings` schema in its manifest (field types: string, text, secret, integer, number, boolean, enum, csv, list, object, json). A new plugin needs nothing else to get a settings form.

- **Where values live.** Every setting, credentials included, is in one file: `harness.config.yaml` (mode 0600, made so at start if others can read it; writes keep YAML comments, kernel/configfile.ts). `harness.config.json` is still read (deprecated; `npm run config:migrate` converts it, and moves an old `harness-data/harness.env` and `sandbox.env` into the YAML). Each option has one place (kernel/options.ts): kernel options at `server.*`/`log.*`, plugin settings at `plugins.config.<id>.<key>` (`settings.fields`, and `settings.env` entries with a `path`, e.g. llm's `providers.azure.key`), variables a process must find in its environment under `env:` (exported unless the shell sets them). The shell variable an option names overrides the file: built-in default < config file < shell; an empty shell variable counts as unset. `HARNESS_HOME`, `HARNESS_CONFIG` and `HARNESS_PLUGINS` are shell only. A config file that does not parse stops the kernel with the file and line, instead of being read as empty. `harness.config.example.yaml` lists every option (generated: `npm run config:example`).
- **Effective config.** Plugins report the values they run with (`k.settings.effective`, or `effectiveConfig` from a process plugin). UIs show them as placeholders. Other plugins can read them too: guard reads a plugin's `approvals` mode this way.
- **Settings UI.** Two tabs. *Config*: the kernel's options and the plugins' `settings.env`, by variable name, in sections (General, Server, Kernel, Provider, Sandbox, Sandbox-Egress; a plugin names its section with `settings.section`), each showing where its value comes from: `shell` (wins; not editable here), `config file`, `default` (the declared `default`) or `unset`. General holds the config file location (shell `HARNESS_CONFIG` > `<home>/locations.json` > the default; re-read on each start), old files not read any more, the plugins on in new chats and custom variables (`env:`); Provider also holds the browser-side LLM settings. *Plugins*: enable/disable and per-plugin settings; a field its shell variable overrides shows a `shell` badge and is read-only. Secret values are masked in `GET /config`; a masked value saved back unchanged keeps the stored one.
- **Writes and restarts.** `PUT /config/plugins/:id` validates against the schema and writes atomically. A field marked `apply: 'live'` or `apply: 'sandbox'` is applied at once through the plugin's `k.settings.onChange` (no kernel restart); `sandbox` fields reach running containers after **Restart sandbox** (`POST /config/sandbox/restart` → the sandbox service's optional `restartAll()`, files kept). Anything else, and every change made by variable name (`PUT /config/env`), needs `kernel/host.ts` to restart the kernel in-process (`POST /config/restart`); requests during a restart wait.
- **Three layers:** server default (plugin settings) → per-session override (a session event, e.g. `sandbox-files.rules`) → per call, within limits. Session settings (provider, model, effort, temperature, tools mode, system prompt) are per session; maxSteps is not yet. Enabled plugins can also be switched off per session (`agent-loop.plugins`, checkboxes under the chat list in ui-web): their tools and context blocks leave that session's system prompt and tool definitions. Which are on in a new session is the agent-loop setting `sessionPlugins` (unset: all); a session's first run pins it as an `agent-loop.plugins` event. Plugins without tools or context (approvals, guard, llm, …) always run; they are replaced, not switched.

## Shipped plugins

The harness repo ships only core plugins (platform, client, example). Application plugins are additional: they live in their own repos and load through `pluginDirs`. Training ops (`trainer`, `train-ops`, `trainer-console`) is in the trainer repo's `harness/plugins`, documented in its `docs/OPS_PLAN.md`. The `telegram` and `gmail` plugins are in a separate messaging repo.

| Plugin | Layer | Runtime | Provides | Requires (optional) | Role | Status |
| --- | --- | --- | --- | --- | --- | --- |
| `llm` | platform | node | `llm` |  | Azure OpenAI, OpenAI-compatible endpoints, Claude on Azure Foundry | done; real Azure verified, non-Azure providers unverified |
| `agent-loop` | platform | node | `agent` | `llm` | Server-side tool-calling loop (12 steps default), message/wake/stop/inject routes, inject queue | done |
| `approvals` | platform | node |  | (`approval-modes`) | Per-session tools mode policy | done |
| `sandbox-podman` | platform | node | `sandbox` | (`egress`) | One rootless Podman container per session | done; verified on real Podman |
| `sandbox-egress` | platform | node | `egress` |  | Host allowlist proxy, nftables lockdown, `egress_allow` (APPROVE) | done; egress verified on real Podman |
| `code-exec` | platform | node |  | `sandbox` (`egress`) | `run_code`, `bash` | done |
| `sandbox-console` | client | node (`host:console`) |  | (`sandbox`) | Consoles for the user only: terminals (pty) or a command box (exec, service- or tool-backed), `/sh`, `/console`; private tools, audited in its own session | done; real podman and browser check pending |
| `sandbox-files` | platform | node |  | `sandbox` | File tools with access rules enforced in code | done |
| `notify` | platform | node | `notify` |  | Notifications: log, live event, pluggable senders | done (off by default); channels: telegram, gmail (messaging repo); answer() lets a channel answer ask\_user |
| `guard` | platform | node | `budget`, `approval-modes` | (`notify`) | Daily budgets per resource, per-plugin approval modes | done (off by default) |
| `scheduler` | platform | node | `scheduler` | `agent` (`notify`) | Scheduled jobs (once, every N, cron): prompt, wake, tool call or plugin action in a chat; missed-run policy, archive/restore/delete rules, `on_approval` for unattended runs; `/schedule`, `schedule_*` tools | done (off by default) |
| `ui-web` | client | node |  |  | Web UI; serves itself at `/` (permission `http:root`) | done |
| `echo-py` | example | process |  |  | Reference process plugin (`examples/plugins`) | done |
| `fs-attach` | client | process (bwrap required) |  |  | `/attach <path>` from user-configured folders, mounted read-only; path completion and blob upload routes, `ui.command` contribution | backend done; composer side pending (`ui.command`) |
| trajectory | client | node | – | – | Trajectory viewer at /api/trajectory/: timeline of model calls, tool calls, approvals, wakes, plugin model calls and summaries with totals, filters, dry replay of any request, diff of two sessions | done |

## Security and testing

**Security model** (summary; the full model, with what each layer does **not** cover, is `docs/SECURITY.md`)

- **API:** localhost only (the guard above) plus a token for every route. Sandbox files are served with a CSP sandbox. Processes of the same user can read the token file; every plugin's browser code shares the page's sign-in.
- **Sandbox:** rootless Podman, one container per session, read-only root, no capabilities, resource limits, workspace in a named volume at `/work`. The host never writes into the sandbox: code goes in with `writeFile`, results come out with `readFile`.
- **Network:** none by default. With `sandbox-egress`, the container reaches only a host allowlist proxy; nftables rules enforce it, and the container is killed if they cannot be applied. New domains need `egress_allow`, which always asks.
- **Plugins:** in-process Node plugins run with full privileges, so only trusted folders run in-process by default. Plugin hosts and process plugins get only their declared secrets, the egress proxy, and (hosts) Node's permission model or (process plugins) bwrap confinement, fail-closed with `plugins.confine.mode: "bwrap"` or a manifest's `"confine": "required"` (`plugins.confine.require: "process"|"strict"` makes that a floor for the whole set-up, SECURITY.md); the kernel makes LLM calls on their behalf. Mail, chat and other external text reaches the model fenced as untrusted content (inject events with untrusted: true, untrusted() in the Python helper); the fence tag carries a hash of the body so the content cannot close it.
- **Secrets** never enter the model's context: credentials live in the config file (0600, never mountable into a plugin), and out-of-process plugins see only the ones they declare.

**Testing**

- `npm test`: 133 unit and integration tests pass (real-Podman tests are skipped without Podman), including capability checks, the same plugin run in-process and in a host, the egress proxy, and the style test. Podman is replaced by a stub; LLMs by a scripted fake.
- Property test: every model request equals `rebuildRequest(log, seq)`.
- Docs-vs-runtime test: each plugin's README lists everything it registers.
- `REAL_PODMAN=1 npm run test:podman`: the same boundaries against real rootless Podman.
- `tests/e2e/run-ui.sh`: browser end-to-end checks (Playwright, mock LLM).
- Style: prettier for JS, black (`-l 100`) for Python, one statement per line, braces always, a doc comment on every named function, a header with an `Example:` in every module.

## Status

Done so far (open work, priorities and open questions are in `PLAN.md`):

- [x] Sandbox and egress plugins on real Podman: verified 2026-11-28 (egress works).
- [x] Real Azure calls: verified 2026-11-28.
- [x] Replay: dry (recorded tool results, byte-identical context) and live, from any seq.
- [x] Branch diff of two forks in the UI (trajectory viewer).
- [x] Rolling summaries and "last K turns plus summary" context control in `agent-loop`.
- [x] Per-session overrides: provider, model, effort, temperature, tools mode and system prompt are kept per session.
- [x] `README.md` no longer gives a kernel line count.
- [x] Plugin capabilities with per-plugin use reports, operator grants, explicit runtimes (`inproc`, `host:<group>`, `process`), plugin hosts with Node's permission model, egress proxy, Python SDK.
- [x] Trajectory viewer plugin.
- [x] `npm run bundle`: capability lint and a bundled server for in-process plugins.
- [x] Per-session "Allow all \<plugin>" on the approval card (for example "Allow all code-exec", "Allow all trainer"); it and "Always allow" also beat a plugin's `always_ask` mode in guard.
- [x] Per-session plugin switches: a running session can drop or re-add enabled plugins' tools and system-prompt blocks (`agent-loop.plugins`).
- [x] Read-only data folders per session (`sandbox-podman.mounts`, confined to `mountRoots`; container restarts on change).
- [x] Git in/out (`sandbox-git`): one host branch imported as a fresh clone (no host config/hooks/path); agent changes exported as bundle + patch blobs; applied to the host only by the user, as a new branch.
- [x] Settings reorganised: Config tab with sections and declared env defaults; live / sandbox-restart plugin settings; hints for root lists.
- [x] Process plugins confined with bubblewrap (`kernel/confine.js`, probe, `confinement` in `/hello`); fail closed on request.

## Decided

| Question | Decision |
| --- | --- |
| Shell access | **No host shell and no "full access" mode, ever.** The harness has no way to run a command except a tool inside the sandbox (a container, or whatever sandbox plugin is loaded). A `!cmd` or `/sh` composer shortcut can only be a sandbox plugin's feature (e.g. sandbox-console's `/sh`: the code-exec `bash` tool), running in that chat's container through the dispatcher like any tool call, never on the host. Interactive consoles are the user's only: their tools are `private` (in no agent tool list, refused to any dispatcher but their plugin) |
| Core or process plugin | No `k` needed → process plugin (any runtime, own repo). `k` needed → core plugin in `plugins/`, in-process (e.g. `scheduler`: lifecycle, policies, subscriptions, `tools.dispatch`, the `agent` service) |
| Policies | Only Node plugins (in-process or plugin hosts) can add policies; process plugins contribute tools, context and events |

## Changelog

| Date | Area | Change |
| --- | --- | --- |
| 2026-12-05 | UI | sandbox-console 0.2.0: `/console inline` opens an ephemeral terminal in a drawer docked below the app (the `/console` command module mounts it and shrinks `#root`; resizable, remembered height, ↗ to the page, ✕ kills the terminal; also killed on page unload and, server-side, after `ephemeralIdleS` without a `POST /terms/:id/ping` heartbeat). `/console newtab` opens the page; a bare `/console` follows the new `openIn` setting (live). The browser terminal client is shared by the page and the drawer (`ui/term-client.js`, served at `/api/sandbox-console/term-client.js`). Leaving the shell (Ctrl-D, `exit`: exit with a code) closes the drawer, the page's terminal tab, and the browser tab when it was the last console of a page opened by `/console newtab`; a killed terminal (code null) stays with `[exited]`. `/console` argument completion filters by what is typed (Enter took the first suggestion). Checked in Chromium (drawer, layout restore, keystrokes over SSE, the page, all exit cases). Test: tests/sandbox-console.test.mjs (default, heartbeat keeps, missing heartbeat reaps only inline terminals). |
| 2026-12-05 | Sandbox | Generic `sandbox-console` plugin (harness 0.4.11; the trainer's console is now `trainer-console`). Kernel: tool specs with `private: true` are left out of `tools.list()` and refused unless the dispatching plugin (`caller`, set by the per-plugin API) owns them. Sandbox contract `console: 'pty'\|'exec'` and `pty(session, {argv, cols, rows, env?, cwd?})` → `{write, resize, kill, onData, onExit}`; across the plugin pipe `kernel/remote.js` keeps the terminal (callbacks in, `{id, write, resize, kill}` out, killed with the kernel or a dead plugin) and `remote-k.js` rebuilds the contract form. sandbox-podman 1.1.0: node-pty (optional, `npm run pty:install`, `SANDBOX_PTY`) around `podman exec -it --detach-keys= -e TERM=xterm-256color`; kill ends the shell's session in the container (`pkill -s`); open terminals keep the container from the idle stop. Console: ephemeral `sandbox-console.data`/`exit` on the console session's SSE with a ring buffer for reconnects, POST input (seq-ordered, gaps skipped after 2 s, 256 KB per batch) and resize, output rate cap with a drop marker; exec consoles with the cwd/env wrapper (trap on fd 9, nonce marker) or configured tools (trainer: `trainer_sandbox_*`, Cancel = clean); audit `console_input`/`console_output`; `/sh` (code-exec `bash` in the chat, allowed by call id) and `/console`. xterm.js (`@xterm/xterm`, `@xterm/addon-fit`) are npm dependencies served by the plugin. Image: vim, tmux, htop, ncurses-term (`SANDBOX_INSTALL` `term`). Tests: tests/sandbox-console.test.mjs (wrapper table on real bash, providers, isolation, ordering, 1 MB paste, flood cap, SSE reconnect, /sh, config guard, fallback, optional real node-pty through the stub), real-podman terminal test. |
| 2026-12-05 | UI | Feeds and notification cards (harness 0.4.9). Kernel: a session is a **feed** when created with `meta: {feed: true}` or its newest `meta` event says `feed: true`; `list()` and `GET /sessions` carry `feed`; plugin protocol `session.create {title, feed}`. ui-web: feeds in a collapsed *Feeds* group, no message box in a feed; `ui.renderer` `merge: true` (same kind and `foldKey` → one block, newest event, all of them in `related`, moved to the newest position); a `notify` renderer replaces the banner; host API `openChat(id)`; critical toasts also in the open chat, browser setting for all. notify 0.2.0: its session is a feed (older ones marked once), `source` on notifications, `ui/notice.js` card. Tests: tests/feeds.test.mjs, tests/toasts.test.mjs. |
| 2026-12-05 | UI | Notification toasts. Kernel: the global feed `GET /stream` adds `notify: {level, title, text, session?, qid?}` to pings of `notify` events (`routes.js` `brief`, texts capped). ui-web: `Toasts.jsx` (model `toasts.js`) shows one toast per notification in any session, bottom right; info/warn fade, critical and `ask_user` questions stay; none for the open, visible chat; click opens the chat. Desktop popups with the browser closed are the separate `notify-desktop` plugin (own repo, a notify sender over `org.freedesktop.Notifications`), not a harness plugin. Test: tests/toasts.test.mjs. |
| 2026-12-06 | Security | Review findings A–E (docs/SECURITY.md). **A**: `/hello` no longer returns the token; every route needs it (reads too) except `/hello` and `/login`; token in `<home>/api-token` (0600, survives restarts); one-time login link → HttpOnly SameSite=Strict cookie (`kernel/auth.js`, `npm run login`); cookie writes need `x-harness-request: 1`; `same-site` requests refused; no token in blob/preview URLs; `PUT /config/env` allowlist and hand-edit-only variables/fields (`handEdit`). **B**: egress proxy admits loopback only for literal `host:port`, never the harness's own ports. **C/D**: `session`/`approval`/`approval_request` kernel-only; `k.approvals.grant` (own sessions); `origin` stamped on plugin events; actor claims need `events.actor`; trusted kinds need literal `events.append`; strict checks need operator grants outside the kernel process; approvals/guard honour kernel-written grants only. **E**: `assets()` realpath containment. Tests: tests/security.test.mjs. |
| 2026-12-06 | Security | Review findings H, J and `plugins.confine.require` (docs/SECURITY.md). **J**: `capabilities.undeclared` defaults to `deny` and a plugin without a `capabilities` block fails to load (the example `echo-py` and test fixtures now declare theirs); unknown `undeclared`/`mode` values stop the kernel. **Trust**: only plugins directly in a `plugins.trusted` folder run in-process (nested repos' `plugins/` no longer inherit trust); a warning for every in-process plugin outside the harness's `plugins/`. **require**: `plugins.confine.require: off\|process\|strict`; kernel-wide violations stop the start before any setup (the kernel releases what it started), per-plugin ones fail that plugin; `/hello` reports `security: {confineRequire, undeclared, capabilitiesMode}`. **H**: the untrusted fence tag is `untrusted-<12 hex of sha256(body)>` (agent-loop `fence()`, Python `untrusted()`), the source attribute is stripped of quotes, angle brackets and newlines. Tests: tests/security.test.mjs, tests/capabilities.test.mjs, tests/agent-extras.test.mjs. |
| 2026-12-06 | Security | Review findings F and G (docs/SECURITY.md). **G**: session scope: a plugin reaches only sessions it created (forks included) and those it was pointed at in this run (its tool ran there, its policy or context block was asked about it, it was handed an event of it, a signed-in route request named it); `capabilities.sessions` `"all"` reaches every session (outside the kernel process only with the operator grant). Applies to `log.*`, `events.emit`, `tools.dispatch`, `context.collect`, `log.fork`, `llm.complete`; `log.list` is filtered. Out-of-process callers get only a provider's `serviceMethods` (new manifest key), session-checked, through `services.get` and `service.call` (`kernel/remote.js` `remoteService`): no sandbox `destroy`/`fork`/`hostDir`, no `egress.add`, no `scheduler.create`. **F**: new capability `inspect` (`tools`, `context`, `ephemeral`) for `tools.list`, `context.collect/list`, `events.onEphemeral`; `services.has` gated by `services.use`; `k.log.blobs` needs `blobs`; policies get `settingsOf(owner)` instead of the kernel (approvals, guard), tool `run` and plugin route handlers get no kernel object. Core manifests declare `serviceMethods`, `inspect`, `blobs` and `"all"` where they serve every session. Tests: tests/security.test.mjs. |
| 2026-12-06 | Security | Session scope that lasts, checked against the trainer repo's plugins. Reach survives restarts from the log (events with `origin: <plugin>`; plugin-dispatched `tool_call`s now carry `origin`; calls to the plugin's tools; `kernel.workedIn`, searched once per session then incrementally) and from user choices: a session named in a signed-in route URL is kept in `<home>/state/session-grants.json` (kernel/session-grants.js: 0600, atomic, dropped on `session.deleted`), shown as `sessionGrants` and revoked with `DELETE /api/plugins/:id/session-grants/:session`. `plugins.grants.<id>.sessions` may name single session ids. `"sessions": ["list"]`: summaries of every session. Reads restricted to subscribed kinds need no reach. `budget.record` offered out of process (train-ops VM hours from its host). sandbox-console: the chat goes in the URL (`POST /open?target=`, `/sh?session=`), manifest `["read","create","list"]` instead of `"all"`. Tests: tests/security.test.mjs, tests/sandbox-console.test.mjs. |
| 2026-12-09 | Config | One config file. Every setting, API keys included, lives in `harness.config.yaml` (written 0600, tightened at start); the shell variable an option names overrides it (default < file < shell). `harness-data/harness.env` and the silently loaded `sandbox.env` are no longer read (start-up warning and a banner under Settings → General); `npm run config:migrate` moves them and a JSON config into the YAML (`--dry-run`; secret values never printed; old files kept as `*.migrated`). JSON configs still load, with a deprecation warning. llm reads its providers from `plugins.config.llm.providers.<azure\|openai\|gemini>` (`AZURE_API_KEY` & co. are now shell overrides); sandbox-podman and sandbox-egress options exist once (17 + 3 were both a field and an env variable); `k.env(name)` resolves a plugin's own options. New `kernel/options.ts`, `harness.config.example.yaml` (generated, `npm run config:example`, checked by a test), `npm run config:get` (`sandbox:build` uses it). Security: the config file (or a folder holding it) is refused as a plugin mount like the data dir; `GET /config` masked env values but returned plugin config raw (discovery `s2.token`, now provider keys): secret-typed values are masked and a masked value saved back keeps the stored one; llm's effective config leaves providers out. Fixes found on the way: `scripts/bundle.mjs` read only `harness.config.json` (a YAML config bundled the default plugins); `npm run login` ignored the configured port; `tests/env-declared.test.mjs` scanned no `.ts` file since the port. Tests: tests/options.test.mjs, tests/config.test.mjs, tests/config-yaml.test.mjs, tests/security.test.mjs, tests/confine.test.mjs. |
| 2026-12-09 | Security | TypeScript port of the decision core (caps, tools, log, session-grants, rpc, remote, approvals, guard). Fixes found on the way: guard took an owner's approval mode from the plugin's own settings view (a plugin could allow_all its ACT tools): now operator config only (`configOf`), self-reported values may only tighten; `tool.progress` from a remote plugin needs session reach; rpc lines capped at 32 MiB, own-property method lookup, no `__proto__` keys; blobs written 0600 via a unique tmp; malformed `session-grants.json` entries dropped. approvals and guard share one `GrantCache` (sdk/grants.ts). |
| 2026-12-09 | Security | TypeScript port of confinement (netproxy, confine, plugin loader). Fixes: plugin.json could set kernel-owned keys (`grants`: session reach, strict capabilities such as acting as `user`, auto-approved mounts, without the operator): now dropped with a warning, `entry` must stay in the plugin folder; the egress proxy treated IPv6 spellings of private addresses (`::ffff:7f00:1`, NAT64, 6to4) as public and compared the harness port by address string (finding B): addresses are parsed and unwrapped, unparsable ones are private (same check in sandbox-egress); plugin hosts could not authenticate to the proxy (`host:<group>` split at the first colon); `refusedMount` follows symlinks. |
| 2026-12-09 | Security | TypeScript port of the edges (request guard, sign-in, settings). Fixes: a plugin manifest's settings key `__proto__.x` wrote to `Object.prototype` (dot-path keys with `__proto__`/`prototype`/`constructor` refused); `PUT /config/env` also refuses glibc/resolver, TLS-trust, PIP/UV/CONDA, container-engine and EDITOR-style variables; a malformed `%`-escape in a route parameter hung the request and ended the server as an unhandled rejection (now 400, plus a 500 catch-all in the host). |
| 2026-12-09 | Security | TypeScript port of the sandbox plugins (step 6b). Fixes: sandbox-files compiled globs (access rules and the model's `fs_list`/`fs_search` filters) to RegExps that backtrack exponentially (18 `*` took 14 s per path; `fs_list` tests up to 2000 paths in the kernel's event loop): now a linear DP matcher, globs capped at 1000 characters; `fs_search` without a working grep compiled the model's regex in the kernel (a nested quantifier stalls the event loop): the fallback is literal-only, a regex runs only in the sandbox's grep; `PUT /config/plugins/:id` with `{config}` validated declared fields only, while sandbox-podman spreads its whole config into the engine: undeclared keys (`podman`, `nsenter`, `nft`: host programs; `envFile`: any host file loaded into the container's environment) went around `handEdit`; the API now refuses a change to any key no field covers. Data folders named `.`/`..` (mounted over the mount folder's parent inside the container) refused; `podman exec --env` names checked for exec and spawn as for terminals; `GET /api/sandbox-podman/roots/:root?path=` ignored `path` (read as a property of URLSearchParams). sandbox-console reused any session named in its state.json as the console session (where its policy auto-allows console tools): now only one it created (`session` header actor); sandbox-git's host-side apply and import base trusted any `sandbox-git.export`/`.repo` event of the session: now only its own (kernel-stamped `origin`, or older events without one). `sandbox-egress/firewall.js` (an unused copy) removed; `parseRoots` shared in `sdk/roots.ts`. Tests: tests/security.test.mjs, tests/mounts.test.mjs, tests/sandbox-git.test.mjs. |
| 2026-12-09 | Security | TypeScript port of the agent-side plugins (step 6b: llm, notify, agent-loop, scheduler, trajectory, ui-web server). Fixes: one unauthenticated `GET /%E0%A4%A` ended the standalone server (`npm start`): ui-web's root handler let `decodeURIComponent` throw out of the request callback; it answers 400 now, and `kernel/serve.ts` turns any throwing or rejecting root handler into a 500. ui-web's dist containment compares with a path separator. A waiting `ask_user` question took a `notify.answer` with its qid from any chat and any writer: now only from its own chat, typed by the user or relayed by notify. llm accepted inherited keys of its provider table (`constructor`) as providers. trajectory counts tools and models in Maps (a `__proto__` name stays a key). Tests: tests/http.test.mjs, tests/ui-ext.test.mjs. |
| 2026-12-09 | Security | TypeScript port of ui-web's React app (step 6c: `web/src` is `.ts`/`.tsx`, `tsconfig.web.json`; `UiApi` from `sdk/ui.ts` types the host API ui-web builds; the settings field schema moved to `sdk/settings.ts`, shared by the kernel and the config editor). Fixes: a tool call named `constructor` (the agent loop logs the model's tool name as sent) found `Object` in the UI's tool card map, threw while rendering and blanked the page for good, since the app reopens that chat on load: the maps keyed by plugin or model names (renderers, panels, tool cards, attach, the command table) have no prototype now, and lookups in fixed tables (languages, statuses, toast levels, field editors, sources) take own properties only. The reasoning effort picker offered `off` and `max`, but the settings merge dropped them: the picker snapped back and messages went out with the default effort. A streamed `delta` without a stream id while no draft existed read `null.content`. The host API's `fetch` dropped headers a plugin passed as a `Headers` object. Test: tests/ui-commands.test.mjs (names, effort settings), tests/toasts.test.mjs. |
| 2026-12-09 | scheduler | A scheduled tool job whose call failed (the tool threw or returned an error, `ok: false`) was not logged as `scheduler.failed`: the scheduler tested `isError`, which a tool returns but the dispatcher's result never has. Found typing the trainer repo's plugins: `k.tools.dispatch` is now typed `Promise<DispatchResult>` (sdk/types.ts: the logged `tool_result` payload, `ok`/`denied`/`aborted`), the kernel's `ToolResultPayload` is that type. |
| 2026-12-09 | Style | The style gate ran on nothing: Node 22 refuses the `.test` extension of `tests/style.test` (now `tests/style.gate.mjs`), and it parsed only JavaScript, so every ported file had left it. TypeScript is checked after `tests/ts-erase.mjs` blanks the types; the gate passes again (122 doc comments written or moved back above their functions, 78 braceless bodies, headers, black). sandbox-files accepted an inherited name (`toString`, `__proto__`) as an access level in a rule (`a in LEVEL`): it failed closed, now own keys only. |
| 2026-12-07 | sandbox-console | The console page (new tab) took its write token from `/api/hello`, which stopped returning it with the sign-in change (A): every POST was refused and no terminal opened. It now uses the sign-in cookie and sends `x-harness-request: 1` like ui-web, and says when the browser is not signed in. term-client: an input error "no such terminal" / "terminal has exited" (kernel restarted, shell died, reaped) ends the terminal instead of failing on every keystroke. Checked in Chrome (Playwright) with the console in-process and in its host. |
| 2026-12-04 | UI | Slash command help: `usage` (markdown with examples) on every built-in and on `ui.command` contributions, shown by `/help <cmd>`, `/<cmd> --help`, `-h`, `?`; `requiresArgs: true` shows it for a bare command (`/title`, `/now`, `/schedule`, `/unschedule`). Command output (`ui.show(md, {title})`: help, /cost, /schedules…) moved from a box between the chat and the stats bar into a read-only, transitory panel inside the message box (`CommandOutput` in App.jsx, one self-contained element so it can be moved), closed by Escape, ✕ or sending. The scheduler's commands have full examples and an options table (`plugins/scheduler/ui/usage.js`); `/schedule help` too. Test: tests/ui-commands.test.mjs. |
| 2026-12-04 | Plugins | New core plugin `scheduler` (in `plugins/`, in-process, async-safe so it also loads in a plugin host; off by default): jobs in a chat once (`in 20m`, `at 09:00`, ISO date) or repeating (`every 1h`, `daily`/`weekdays HH:MM`, cron via croner, time zone per job). Actions: prompt (`agent.inject`, source `scheduler`), wake, tool call (`k.tools.dispatch`, actor `scheduler`), plugin action (`scheduler.action`, user-only, runs inside the registering plugin). Jobs carry no permissions: tools mode, policies, approvals, plugin switches and folder access are checked at each run; a job's `tools` can be `ask`/`off` (policy `scheduler-tools-mode`) but never `auto`. `on_approval: wait | deny | timeout` for runs that hit an approval with nobody there (abort the tool call or stop the run, logged; notify ping when waiting). Missed runs: within `graceSeconds` run normally; later, one-off jobs catch up once (prompt marked late, optional `max_late`), repeating jobs skip and log the count; never several runs in a row; late timers after sleep handled the same way; checked at start-up. Archive pauses a chat's jobs, restore resumes them (runs in between skipped, expired one-offs removed), delete removes them with a kernel log line and a record in `jobs.json` `removed`; every removal logged with its reason. Agent tools `schedule_create` (APPROVE, the card shows the next runs), `schedule_list`, `schedule_cancel`; limits: min interval, jobs per chat, repeating agent jobs need `max_runs`/`until`, chain depth. Routes `/api/scheduler/jobs` (list, create, cancel, run now, pause, resume), `/actions`; slash commands `/schedule`, `/schedules`, `/unschedule`; renderer for `scheduler.*` events. agent-loop: service `agent` 1.1.0 adds `settings(session, patch)`. Kernel: a policy's `approve` reason replaces the APPROVE tier's generic one (the call still always needs approval). Tests: tests/scheduler.test.mjs (restart on the same home via `boot({home})`). Principle added: plugins that need `k` are core plugins, the others process plugins. |
| 2026-12-04 | UI | Slash commands. `ui.command` contributions load with the other UI points (`extensions.js`); `web/src/commands.js` parses (`//` escapes, shell-split `argv` plus raw `rest`), builds the table (built-ins win, plugin commands also as `/plugin:name`, which completion lists only when a colon is typed or the short name belongs to another command), runs (errors and switched-off plugins become notices) and completes names and arguments. Composer: `/` popup (↑/↓, Tab, Enter picks or runs, Escape), commands never reach the model, output box for `/help`, `/cost`, `/context`, `/plugins`. Built-ins (`web/src/builtins.js`) on existing routes: help, new/clear, fork, title, archive, export, model, effort, tools, plugins, compact, context, cost, retry, regen, stop, now, upload, approve, deny. Host API `sendMessage(text, {images, meta, interrupt})` (the composer's send path). sandbox-git contributes `/repos`. Test: tests/ui-commands.test.mjs. |
| 2026-12-04 | UI | Request modal (`web/src/Requests.jsx`): asks, one at a time, about tool calls waiting for approval in chats other than the open one (an agent in the background, a plugin such as sandbox-console dispatching in its own session) and about folder access a plugin asks for that is neither approved nor denied. Each says who asks for what and what Approve and Deny do (for folders: mounted after a restart and what the plugin can then do, or not confined yet; deny: not mounted, not asked again, still approvable in Settings); "Later" hides one until reload; "Open chat" for tool calls; "Restart now" after a folder approval. Kernel: `GET /approvals` (pending calls in all sessions, with `actor`), `GET /access-requests`, `deny` on `POST /config/mounts/:id` (`plugins.deniedMounts`). Test: tests/requests.test.mjs. |
| 2026-12-04 | Security | Confinement usability: `confinement.mounts` gives every sandbox mount with its source, shown under "Sandbox" in the plugin card (read-only and read-write mounts, network, pending folder requests, interpreter probe). Python plugins get their import folders mounted read-only: the kernel probes the plugin's interpreter once, unconfined (`sys.path`, setuptools editable finders), same refusal rules plus `$HOME`, source `interpreter`; off with `plugins.confine.python: false`. SDK `describe_import_error`; the trainer plugin reports a missing `trainer_client` as an import problem (interpreter, location outside the sandbox, mounted or not) instead of "not configured". Tests: tests/confine.test.mjs (trainer: tests/test_harness_plugin.py). |
| 2026-12-04 | UI | Settings → Plugins shows where each plugin runs (badge: in-process, plugin host, process · bwrap / unconfined; tooltip: the config that decided it) and a read-only summary of `plugins.trusted`, `plugins.runtime` and `plugins.confine` (`GET /config`: `where` per plugin, `runtimeConfig`). Example config and README list the three keys. |
| 2026-12-04 | Plugins | `sandbox.spawn` works from plugin hosts and process plugins: the kernel keeps the process and forwards its output to callbacks (`withRemoteSpawn`), the host turns that back into streams (`localSpawn`), the kernel kills them on stop or when the plugin is gone. `k.log.blobs` in plugin hosts (async), `blobs.get`; the Python helper encodes bytes as `$b64`. jupyter 0.2.0 runs in its own plugin host by default (no `exec`, capability `blobs`). Tests: tests/remote-spawn.test.mjs (fixture `spawn-demo` in-process and in a host). |
| 2026-12-04 | Logging | Levels reclassified: folders in plugin dirs that are not plugins, unreadable configured plugin dirs, symlinks and egress refusals warn (with a hint when a folder's plugins sit one level down); broken manifests, enabled plugins that do not exist and plugins not loaded for dependency reasons are errors; each loaded plugin, operator grants and a start-up summary are info; llm per-request lines moved to debug (HTTP errors warn). Console output goes to stdout (`log.console`). Test: tests/logging.test.mjs. |
| 2026-12-04 | Docs | `PLAN.md` split from this file: open work, pinned items and open questions live there; "Status" here keeps what is done. |
| 2026-12-04 | UI | Side-pane tabs (`ui.panel`) and `ui.toolbar` buttons of plugins switched off in a chat are hidden there; `openPanel` refuses with a notice. Renderers and tool cards stay for old events. |
| 2026-12-03 | Security | `config-dir:<key>` mount entries (the folder of a file setting; a bind-mounted file goes stale when an editor replaces it). Used by discovery 0.2.7 (`emacsExport`, `notesOrgFile`); trainer plugin 0.1.1 mounts `~/.aws` read-only, `config_dir`, `repo_dir`, optional `ssh_dir`. |
| 2026-12-03 | Security | Folder access needs consent: `capabilities.fs` and `mounts` requests of process plugins and plugin hosts are granted only when listed in `plugins.approvedMounts` (or operator grants); `POST /config/mounts/:id`, `mounts` per plugin in `GET /config`, "Folder access" in the plugin card with Approve / Revoke and a header badge; `confinement.pending`. Tests in tests/confine.test.mjs, tests/fs-attach.test.mjs. |
| 2026-12-03 | Security | `docs/SECURITY.md` (threat model, per-runtime limits, UI token, gaps). Process plugins run under bwrap (`kernel/confine.js`; `plugins.confine` mode `auto`/`bwrap`/`none`, per-plugin overrides, extra `ro`; manifest `"confine": "required"` and `"mounts": {"ro": ["config:<key>"]}`; probe with a canary; mounts of `/` or the data dir refused); `confinement` in `/hello` and the capability report; `initialize` gets `userHome` and `confinement`. Capability `blobs` with `blobs.put` / `begin` / `write` / `commit` / `abort` (streamed into `Blobs.writer()`), Python `put_blob` / `put_file`. New plugin `fs-attach`. Tests: tests/confine.test.mjs, tests/fs-attach.test.mjs. |
| 2026-12-03 | Sandbox | `sandbox.spawn?(session, argv, {env, cwd})` in the sandbox contract: a long-lived process with stdio pipes (no lock, no timeout; dies with the sandbox's processes). sandbox-podman implements it with `podman exec -i`. For plugins that keep a process running in the sandbox (language kernels, consoles); callers must run in-process. Test: tests/sandbox.test.mjs. |
| 2026-12-03 | Harness | Plugins on in new chats (agent-loop `sessionPlugins`, live; `GET /agent-loop/plugins`; pinned on a session's first run) edited in Config → General. Config and env file locations editable (`PUT /config/locations`, `<home>/locations.json`, shell `HARNESS_CONFIG`/`HARNESS_ENV_FILE` win; restart warning, optional copy). Tests added. |
| 2026-12-02 | Harness | Settings: Chat and Environment tabs merged into a sectioned Config tab (sidebar General/Server/Kernel/Provider/Sandbox/Sandbox-Egress, `settings.section`); env fields declare `default` and show source `default`. Field `apply: live\|sandbox` + `k.settings.onChange` apply plugin settings without a restart; `POST /config/sandbox/restart` + sandbox `restartAll()` and a "Restart sandbox" button. Help and examples for sandbox-git roots and data folder roots. Data folders: one naming rule (`as`, else sub-folder, else root name); a whole root mounts under its root name. Tests: live settings, restartAll, tests/mounts.test.mjs, config UI e2e. |
| 2026-11-30 | Harness | Read-only data folders (sandbox-podman `mountRoots`, `sandbox-podman.mounts`, routes, context) and the `sandbox-git` plugin (repo_import APPROVE / repo_export READ, user-only apply route, export card, "Data & repos" panel). Worktrees and RO-mounted repos rejected: a worktree needs the host `.git` writable and shares its hooks/config. Tests: tests/sandbox-git.test.mjs (podman stub + real git). |
| 2026-11-30 | Harness | Per-session plugin switches: `agent-loop.plugins` event, `GET /agent-loop/sessions/:id/plugins`, sidebar checkboxes in ui-web. Kernel: `k.context.list()`, `plugin` on collected blocks, dispatcher `unavailable` refusal. Test added. |
| 2026-11-29 | Plan | Split from the combined plan: this file is the harness part; training ops moved to the trainer repo (`docs/OPS_PLAN.md`). Architecture diagram redrawn in Mermaid. Application plugin rows dropped from Shipped plugins. |
| 2026-11-26 | Harness | Approval card gets "Allow all \<plugin>" (per session, every ACT tool of the plugin; APPROVE still asks). approval\_request carries owner; POST /approvals accepts scope: "plugin" and logs plugin. Guard honours per-session grants (tool or plugin) over always\_ask. Tests added (unit + UI scenario). Remaining-work and phase status updated; real Podman with egress and Azure verified by hand; discovery removed from this doc (own doc now). |
| 2026-11-22 | Harness | Plugin capabilities (declared in plugin.json, checked on every k call, reported per plugin, operator grants). Explicit runtimes: inproc, host:\<group> (plugin host process with Node's permission model and only declared secrets) and process; egress proxy for out-of-process plugins; process protocol v2 with function handles and a Python SDK; untrusted content fenced for the model. New core plugin trajectory (viewer). npm run bundle (capability lint + bundled server). train-ops made async-safe and runs in its own host by default. New messaging repo with telegram and gmail plugins (tools, notify senders, Telegram replies answer ask\_user). Style test enabled and passing. |
| 2026-11-22 | Plan | Plan doc restructured into the harness and training ops parts. The `ops` plugin split into `notify` and `guard` (platform) and `train-ops` (application). |
| 2026-11-21 | Harness | UI-posted plugin events, `llm.complete` for process plugins (logged as `llm_call`), in-process restart host, versioned plugin dependencies; new plugins `discovery` and `sandbox-files`. |
| 2026-11-19 | Harness | ACT fails closed; every model call logged as `request` (plus `tools` on change) and rebuildable; `agent.inject()` and `POST /sessions/:id/inject` queue watchdog wakes until the session is idle. |
| 2026-11-18 | Harness | Sandbox contract made backend-agnostic: the host never writes into the sandbox; egress via a host allowlist proxy plus nftables. Readability pass: one statement per line, doc comments everywhere. |
| 2026-11-15 | Harness | Plugin kernel done; existing features ported as plugins; sandbox plugins built (Podman tested through a stub only). |
| 2026-11-14 | Plan | First version of the plan. |
