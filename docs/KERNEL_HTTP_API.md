# Kernel HTTP API

Mounted at `/api` (Vite middleware, or `node kernel/serve.js`). Every request first passes the guard: `Host` must be
localhost/127.0.0.1/[::1] (or in `ALLOWED_HOSTS`), `Origin` (if sent) must equal `Host`, `Sec-Fetch-Site: cross-site` and `same-site` are refused.

Auth levels (kernel/auth.js, SECURITY.md "HTTP API"):
- **token** (default for every method, GETs included): the `x-harness-token` header, or the browser's sign-in cookie. With the
  cookie, a request that is not GET/HEAD must also send `x-harness-request: 1`. The token is in `<home>/api-token` (0600) and
  survives restarts; `GET /hello` never returns it.
- **query**: token, or `?token=` (plugin routes only; avoid it, URLs leak). The kernel's own routes no longer use it.
- **none**: `GET /hello` and `GET /login` only (a plugin route may opt in; think twice).

Browsers sign in with the one-time link the server prints at start (`npm start`, `npm run dev`); `npm run login` prints a fresh one.

## Core routes
| route | auth | purpose |
|---|---|---|
| `GET /hello` | none | not signed in: `{kernel, authenticated: false, login}` only. Signed in: `{ kernel, authenticated: true, security: {confineRequire, undeclared, capabilitiesMode}, plugins:[{id,status,error,provides,requires,mode,confinement,contributions}], tools, services }`; `confinement`: `{mode: "bwrap"\|"node-permission"\|"none", why?, ro?, rw?, net?, userns?, permissions?, pending?, mounts?, interpreter?}` (`userns: false`: bwrap could not forbid nested user namespaces; `permissions`: a plugin host under bwrap also runs with Node `--permission`) (SECURITY.md, PLUGIN_PROTOCOL.md) |
| `GET /login?code=` | none | one-time login code (`<expiry>.<nonce>.<hmac>`, signed with the token) → 303 to `/` with the sign-in cookie (`HttpOnly; SameSite=Strict; Path=/api`); 403 page when expired, reused or forged |
| `POST /logout` | token | clears this browser's cookie |
| `GET /plugins/:id/capabilities` | token | `{id, mode, declared, used, denied, unused, policy, grants, sessionGrants}` (docs/PLUGIN_CONTRACT.md, Capabilities) |
| `DELETE /plugins/:id/session-grants/:session` | token | revoke a session the user pointed the plugin at (`sessionGrants`); 404 when there was none. The plugin keeps a session it created or wrote to (docs/SECURITY.md) |
| `GET /logs` | token | recent kernel log lines `{level, file, lines:[{ts, level, scope, text}]}`; `?level=warn&scope=llm&limit=200` |
| `GET /managed/busy` | token | managed mode only (404 otherwise): `{busy, why: [text]}`: tool calls in flight and what services' optional `busy()` report (agent turns, scheduler jobs, sandbox commands and terminals); the gateway does not stop a busy kernel. In managed mode every write under `/config`, `/logs*` and `DELETE /plugins/:id/session-grants/:session` answer 403 (docs/SECURITY.md, Managed mode) |
| `POST /logs/level` | token | `{level: "debug"\|"info"\|"warn"\|"error"}`: change the log level until restart |
| `GET /sessions` | token | `{ sessions:[{id,title,created,updated,lastSeq,fork}] }` |
| `POST /sessions` `{title}` | token | create → `{id}` |
| `GET /sessions/:id` | token | `{id,title,lastSeq,fork}` |
| `DELETE /sessions/:id` | token | runs `session.deleted` hooks, deletes the log (409 if it has forks) |
| `POST /sessions/:id/archive` | token | runs `session.archived` hooks, moves the log to `sessions/archive/` (workspace and blobs kept; 409 if it has live forks) |
| `GET /archive` | token | archived sessions `{sessions:[{id,title,created,updated,lastSeq,fork}]}` (read from disk) |
| `POST /archive/:id/restore` | token | moves it back and runs `session.restored` (409 if it is a fork of a session that is not live) |
| `DELETE /archive/:id` | token | runs `session.deleted` hooks (workspace removed), deletes the archived log (409 if archived forks need it) |
| `POST /sessions/:id/title` `{title}` | token | appends a `meta` event |
| `GET /sessions/:id/events?since=N` | token | `{events, lastSeq}` along the branch |
| `POST /sessions/:id/events` `{kind, payload}` | token | append a UI event of a kind some plugin accepted (`k.events.acceptUser`); actor `user`; 403 unknown kind, 400 bad payload (plugin validator), 413 > 1 MB → `{seq}` |
| `GET /sessions/:id/log` | token | raw JSONL download |
| `POST /sessions/:id/fork` `{at, title?}` | token | `{id}`; runs `session.forked` hooks |
| `GET /sessions/:id/stream?since=N` | token | SSE. `event: event` (id = seq, resumable via `Last-Event-ID`) and `event: ephemeral` |
| `GET /stream` | token | SSE ping `{session, seq, kind}` per persisted event (sidebar refresh); a `notify` event also carries `notify: {level, title, text, session?, qid?}` (title ≤200, text ≤1000 chars) for toasts |
| `GET /approvals` | token | Tool calls waiting for a human in every session, oldest first: `{approvals: [{session, title, call_id, tool, owner, description, tier, args, reason, actor, ts}]}`; `actor`: who dispatched it (`agent`, a plugin id). Used by the UI's request modal. |
| `GET /access-requests` | token | Folder access plugins ask for that is neither approved nor denied: `{plugins: [{plugin, description, where, requests: [{path, mode, source}]}]}` |
| `GET /mandates[?session=<id>]` | token | Mandates, newest first: `{mandates: [{id, session, title, created, expires, status, commit, autopilot?, rules, used, pinned, approvedBy?}]}`; `status`: `proposed`, `active`, `revoked`, `expired`, `exhausted` |
| `POST /mandates` `{title, expires, commit?, autopilot?: {runs, maxStepsPerRun?}, rules, session?}` | token | Propose a mandate (SECURITY.md finding R). Without `session` a new chat is made for it (and removed again if the proposal is refused); with one, only while that chat holds no agent activity. `expires`: seconds since the epoch, at most 14 days ahead. `autopilot` lets the `tasks` plugin start up to `runs` (1..100, no default) runs of at most `maxStepsPerRun` (default 15, at most 50) steps without a user message. A rule is `{tool, maxCalls?, envelope?}`: `envelope` is the tool owner's format, or `{args: {properties: {name: {const\|enum\|type\|minimum\|maximum\|maxLength\|pattern}}, required?, additionalProperties?}}`. 409 if the chat already has a mandate or has begun. Response `{mandate, session}` |
| `GET /mandates/:id`, `GET /mandates/:id/uses` | token | One mandate; its `mandate_use` events |
| `POST /mandates/:id/approve` `{expires?, maxCalls?: {ruleId: n}, remove?: [ruleId], autopilotRuns?: n}` | token | Approve (409 once the chat has agent activity). The edits can only narrow. The tool owners' `pin` hooks run first; a failing one refuses (502) |
| `POST /mandates/:id/narrow` (same body), `POST /mandates/:id/revoke` `{reason?}` | token | Narrow an active mandate (never widen: 409); end a proposed or active one |
| `POST /approvals/:callId` `{session, granted, reason?, remember?, args?}` | token | appends `approval`, resumes the paused dispatch (404 if nothing is pending). `args`: arguments edited by the approver, validated against the tool schema (400 if invalid), logged on the `approval` event and re-checked by every policy before the tool runs; response `{ok, edited}` |
| `GET /blobs/:sha?mime=image/png` | token | blob bytes (only image mimes are echoed; CSP-sandboxed) |
| `GET /contributions?point=` | token | extension-point data from plugins |
| `GET /assets/:plugin/:file`, `GET /assets/:plugin/:sub/:file` | token | static browser modules a plugin published with `k.assets` (one subdirectory level, e.g. vendored libraries; js, mjs, css, json, svg, png) |

## Plugin routes shipped
| route | auth | plugin |
|---|---|---|
| `GET /llm/config` | token | llm — provider status, allowed models |
| `POST /agent-loop/sessions/:id/message` `{text, images:[dataURL], settings}` | token | agent-loop — append `user`, start the run (202; 409 if already running) |
| `POST /agent-loop/sessions/:id/wake` `{settings?}` | token | agent-loop — run without a new user message |
| `POST /agent-loop/sessions/:id/stop` | token | agent-loop — abort the run (kills the sandbox container) |
| `GET /agent-loop/sessions/:id/status` | token | agent-loop — `{running}` |
| `GET /agent-loop/sessions/:id/summaries/:seq` | token | agent-loop — what the model sees in place of the events a compaction (or summary) `seq` covers, as of that point in the chat: `{seq, legacy, compaction, summaries, sections: {notes, goal, said, pinned}, messages}` (404 for any other seq; `legacy` is a first-format summary: notes only) |
| `GET /agent-loop/sessions/:id/plugins` | token | agent-loop — plugins adding tools or context and whether each is on for this session `{plugins:[{id,enabled,tools,context}], disabled}`; switch with `POST /sessions/:id/events {kind:"agent-loop.plugins", payload:{disabled:[ids]}}` |
| `GET /agent-loop/sessions/:id/view` | token | agent-loop — what the model is offered now, as plain data: `{mode: {id, pinned, by, reason, when, playbook, source} \| null, modes: [{id, when, source, toolsets, off, playbook}], system, blocks: [{id, plugin, toolset, playbook, offered, chars, text}], tools: [{name, group, offered, loaded, description, sent}]}` (the Agent view of the web UI) |
| `GET /sandbox-podman/sessions/:id/mounts` | token | sandbox-podman — the session's read-only data folders `{dir, roots, mounts}`; set with `POST /sessions/:id/events {kind:"sandbox-podman.mounts", payload:{mounts:[{root,path,as?}]}}` |
| `GET /sandbox-podman/roots/:root?path=` | token | sandbox-podman — sub-folders of a data root `{root, path, dirs}` |
| `POST /sandbox-git/sessions/:id/import` | token | sandbox-git — import/update a host repo branch `{root, path, name?, branch?, depth?}` |
| `POST /sandbox-git/sessions/:id/export` | token | sandbox-git — export a workspace repo `{name}` → `{seq}` |
| `POST /sandbox-git/sessions/:id/apply` | token | sandbox-git — fetch an export into a host repo as a new branch `{seq, root?, path?, branch?}` (user only) |
| `GET /sandbox-git/sessions/:id/repos` | token | sandbox-git — imported repos `{roots, repos}` |
| `GET /code-exec/health` | token | code-exec — sandbox health `{ok, problems, warnings}` |
| `GET /code-exec/file?session&path` | token | code-exec — a file from the session's workspace (CSP `sandbox`, nosniff, traversal/symlink-safe, 10 MB) |
| `POST /ui-web/import` `{conversations}` | token | ui-web — turn old chats into sessions |
| `POST /config/mounts/:id` `{approve?: [{path, mode?}], deny?: [{path}], revoke?: [path] \| "all"}` | token | approve, deny or revoke folders a plugin asks for (`plugins.approvedMounts`; only requested paths, never wider than requested, never `/` or the data dir). `deny` records the answer in `plugins.deniedMounts` (nothing is mounted either way; the request modal stops asking; approving later clears it) → `{approved, mounts, restartNeeded}`. `GET /config` lists them per plugin as `mounts: [{path, mode, source, approved, refused?, denied?}]` |
| `GET /fs-attach/roots`, `GET /fs-attach/complete?prefix=` | token | fs-attach — configured roots / path candidates `{items:[{path, dir}]}` (only inside the roots) |
| `POST /fs-attach/attach` `{path, session?}` | token | fs-attach — store a file from a root as a blob → `{blob, name, size, mime, path}`; logs `fs-attach.attached` when `session` is given |

## Example
```bash
TOKEN=$(cat harness-data/api-token)                                 # or $HARNESS_HOME/api-token
ID=$(curl -s -X POST localhost:8787/api/sessions -H "x-harness-token: $TOKEN" \
       -H 'content-type: application/json' -d '{"title":"demo"}' | jq -r .id)
curl -s -X POST localhost:8787/api/agent-loop/sessions/$ID/message -H "x-harness-token: $TOKEN" \
     -H 'content-type: application/json' -d '{"text":"hello"}'      # 202 {"seq":2}
curl -N localhost:8787/api/sessions/$ID/stream -H "x-harness-token: $TOKEN"   # server-sent events
```

## Configuration

All need the token. They edit the one config file, `harness.config.yaml` (atomically, mode 0600, YAML comments kept; keys outside the schemas are kept; a deprecated `harness.config.json` is edited as JSON). A shell variable an option names overrides the file. Changes apply after a restart.

| route | does |
|---|---|
| `GET /config` | `{managed, writable, restartable, restartNeeded, sandboxRestartable, configPath, locations: {config: {path, source: shell\|file\|default, default, variable}}, legacy: [{file, message}], pluginsFromEnv, enabledListed, plugins: [{id, description, status, error, enabled, default, requires: [{name, range}], optional, provides: [{name, version}], engines, problems, confirmDisable, reload, fields, schemaErrors, section, sectionOrder, config, shell, shellValues, effective}], kernelVersion, kernel: {fields, config, shell, shellValues}, envFields: [{plugin, section, key, path, shellOnly, type, default?, …}], env: {KEY: {source: shell\|file\|default\|unset, set, shell, value}}}`. `config` is the file's (secret-typed values masked), `shell` maps keys of it the shell overrides to the variable, `shellValues` maps them to `{name, value, error?}` (the shell's value, masked for secrets; `error`: it does not parse and is ignored); `section`: the Config tab section that shows all the plugin's options (null: its card). `kernel` holds the kernel's options with a place in the file, fields keyed by their path (`server.port`, `plugins.confine.mode`; `env` = the shell variable), edited with `PUT /config/kernel`. `envFields` are the process variables (`settings.env`, held at `env.KEY`) and the shell-only kernel variables; `legacy` lists old files no longer read (harness.env, sandbox.env, a JSON config). `section` is the Config-tab section (kernel vars: their `group`; plugin vars: `settings.section`, else the plugin id); `source: default` = set nowhere, `value` is the declared default. Secret values are masked |
| `PUT /config/plugins/:id` | `{values: {key: value \| null}}` (null unsets) or `{config: {...}}` (whole object) → validated against the plugin's `settings.fields` (a field with `handEdit: true`, and any key no field covers, cannot change here: edit the config file); 400 `{errors}` → `{ok, config, restartNeeded, sandboxRestart, shadowed: ["key (VAR)"]}` (`shadowed`: keys this save changed that the shell overrides). When every changed field has `apply: live\|sandbox` and the plugin registered `settings.onChange`, the change is applied at once (`restartNeeded: false`); `sandboxRestart: true` when running sandboxes keep old settings until restarted |
| `GET /config/plan?id=&enabled=true\|false` | what else changes: `{enable: [ids], disable: [ids], problems: [], confirm: message\|null}` (kernel/deps.js) |
| `PUT /config/enabled` | `{id, enabled, cascade?, confirmed?}` → writes `plugins.enabled` (materialized from the defaults on first use). With `cascade` the plan's dependencies/dependents change too. A plugin with `settings.confirmDisable` answers 409 `{confirm}` until `confirmed: true` → `{changed, warnings}` |
| `PUT /config/locations` | `{config?: path \| null, copy?}` → choose the config file (null: the default). Written to `<home>/locations.json` and used from the next restart (`configPath` is the file in use, `locations` the one the next start uses). `copy` copies the current file to a new path that does not exist yet (0600). 409 when the shell sets it (`HARNESS_CONFIG`); 501 without the host |
| `PUT /config/kernel` | `{values: {path: value \| null}}` → kernel options by their path, typed as their field (`{"server.port": 8788, "log.file": false, "server.allowedHosts": ["a:1"]}`; null removes it from the file). 400 `{errors}` for unknown paths, bad values and hand-edit options (`pluginDirs`, `plugins.trusted`, `plugins.runtime`, `plugins.grants`, `plugins.confine.*`, `capabilities.*`, …: edit the file) → `{ok, restartNeeded: true, shadowed: ["path (VAR)" the shell overrides]}` |
| `PUT /config/env` | `{set: {KEY: "value"}, unset: ["KEY"]}` → sets options by variable name, each where the config file holds it (`PORT` → `server.port`, `AZURE_API_KEY` → `plugins.config.llm.providers.azure.key`, `SANDBOX_IDLE_MIN=30` → `plugins.config.sandbox-podman.idleMs: 1800000`, a declared process variable → `env.KEY`); the Config tab uses it for process variables only; values are typed by the option (numbers, booleans, csv as a list). Only options the kernel or a plugin declares (`settings.env`, `capabilities.secrets`); 400 for undeclared ones, shell-only ones (`HARNESS_HOME`, `HARNESS_CONFIG`, `HARNESS_PLUGINS`) and hand-edit-only ones (`PATH`, `LD_*`, `NODE_*`, `PYTHON*`, `*_PROXY`, `SANDBOX_RUN_ARGS`, fields with `handEdit: true`; SECURITY.md). → `{ok, restartNeeded, shadowed: [names the shell overrides]}` |
| `POST /config/sandbox/restart` | kills every running sandbox container (files kept; busy ones skipped) through the sandbox service's optional `restartAll()`; they start again with current settings on next use → `{ok, restarted}`. 404 when the backend has no `restartAll` |
| `POST /config/restart` | stops every plugin and starts a fresh kernel in the same process (kernel/host.ts), re-reading the config file. The API token stays (it is the host's), so a signed-in browser only reloads. 501 when the kernel was not started by the host |

Without a config file (a kernel created with an explicit `config`, as in tests) the write routes answer 409.
