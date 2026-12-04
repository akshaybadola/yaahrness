# Kernel HTTP API

Mounted at `/api` (Vite middleware, or `node kernel/serve.js`). Every request first passes the guard: `Host` must be
localhost/127.0.0.1/[::1] (or in `ALLOWED_HOSTS`), `Origin` (if sent) must equal `Host`, `Sec-Fetch-Site: cross-site` is refused.
Auth levels: **none** (GET, same-origin only), **token** (`x-harness-token` header; the token comes from `GET /hello` and changes on every start),
**query** (header or `?token=`; used for `<img>`/`<iframe>` URLs).

## Core routes
| route | auth | purpose |
|---|---|---|
| `GET /hello` | none | `{ kernel, token, plugins:[{id,status,error,provides,requires,mode,confinement,contributions}], tools, services }`; `confinement`: `{mode: "bwrap"\|"node-permission"\|"none", why?, ro?, rw?, net?, pending?, mounts?, interpreter?}` (SECURITY.md, PLUGIN_PROTOCOL.md) |
| `GET /plugins/:id/capabilities` | none | `{id, mode, declared, used, denied, unused, policy, grants}` (docs/PLUGIN_CONTRACT.md, Capabilities) |
| `GET /logs` | token | recent kernel log lines `{level, file, lines:[{ts, level, scope, text}]}`; `?level=warn&scope=llm&limit=200` |
| `POST /logs/level` | token | `{level: "debug"\|"info"\|"warn"\|"error"}`: change the log level until restart |
| `GET /sessions` | none | `{ sessions:[{id,title,created,updated,lastSeq,fork}] }` |
| `POST /sessions` `{title}` | token | create → `{id}` |
| `GET /sessions/:id` | none | `{id,title,lastSeq,fork}` |
| `DELETE /sessions/:id` | token | runs `session.deleted` hooks, deletes the log (409 if it has forks) |
| `POST /sessions/:id/archive` | token | runs `session.archived` hooks, moves the log to `sessions/archive/` (workspace and blobs kept; 409 if it has live forks) |
| `GET /archive` | none | archived sessions `{sessions:[{id,title,created,updated,lastSeq,fork}]}` (read from disk) |
| `POST /archive/:id/restore` | token | moves it back and runs `session.restored` (409 if it is a fork of a session that is not live) |
| `DELETE /archive/:id` | token | runs `session.deleted` hooks (workspace removed), deletes the archived log (409 if archived forks need it) |
| `POST /sessions/:id/title` `{title}` | token | appends a `meta` event |
| `GET /sessions/:id/events?since=N` | none | `{events, lastSeq}` along the branch |
| `POST /sessions/:id/events` `{kind, payload}` | token | append a UI event of a kind some plugin accepted (`k.events.acceptUser`); actor `user`; 403 unknown kind, 400 bad payload (plugin validator), 413 > 1 MB → `{seq}` |
| `GET /sessions/:id/log` | none | raw JSONL download |
| `POST /sessions/:id/fork` `{at, title?}` | token | `{id}`; runs `session.forked` hooks |
| `GET /sessions/:id/stream?since=N` | none | SSE. `event: event` (id = seq, resumable via `Last-Event-ID`) and `event: ephemeral` |
| `GET /stream` | none | SSE ping `{session, seq, kind}` per persisted event (sidebar refresh); a `notify` event also carries `notify: {level, title, text, session?, qid?}` (title ≤200, text ≤1000 chars) for toasts |
| `GET /approvals` | none | Tool calls waiting for a human in every session, oldest first: `{approvals: [{session, title, call_id, tool, owner, description, tier, args, reason, actor, ts}]}`; `actor`: who dispatched it (`agent`, a plugin id). Used by the UI's request modal. |
| `GET /access-requests` | token | Folder access plugins ask for that is neither approved nor denied: `{plugins: [{plugin, description, where, requests: [{path, mode, source}]}]}` |
| `POST /approvals/:callId` `{session, granted, reason?, remember?, args?}` | token | appends `approval`, resumes the paused dispatch (404 if nothing is pending). `args`: arguments edited by the approver, validated against the tool schema (400 if invalid), logged on the `approval` event and re-checked by every policy before the tool runs; response `{ok, edited}` |
| `GET /blobs/:sha?mime=image/png&token=` | query | blob bytes (only image mimes are echoed; CSP-sandboxed) |
| `GET /contributions?point=` | none | extension-point data from plugins |
| `GET /assets/:plugin/:file`, `GET /assets/:plugin/:sub/:file` | none | static browser modules a plugin published with `k.assets` (one subdirectory level, e.g. vendored libraries; js, mjs, css, json, svg, png) |

## Plugin routes shipped
| route | auth | plugin |
|---|---|---|
| `GET /llm/config` | none | llm — provider status, allowed models |
| `POST /agent-loop/sessions/:id/message` `{text, images:[dataURL], settings}` | token | agent-loop — append `user`, start the run (202; 409 if already running) |
| `POST /agent-loop/sessions/:id/wake` `{settings?}` | token | agent-loop — run without a new user message |
| `POST /agent-loop/sessions/:id/stop` | token | agent-loop — abort the run (kills the sandbox container) |
| `GET /agent-loop/sessions/:id/status` | none | agent-loop — `{running}` |
| `GET /agent-loop/sessions/:id/plugins` | none | agent-loop — plugins adding tools or context and whether each is on for this session `{plugins:[{id,enabled,tools,context}], disabled}`; switch with `POST /sessions/:id/events {kind:"agent-loop.plugins", payload:{disabled:[ids]}}` |
| `GET /sandbox-podman/sessions/:id/mounts` | none | sandbox-podman — the session's read-only data folders `{dir, roots, mounts}`; set with `POST /sessions/:id/events {kind:"sandbox-podman.mounts", payload:{mounts:[{root,path,as?}]}}` |
| `GET /sandbox-podman/roots/:root?path=` | none | sandbox-podman — sub-folders of a data root `{root, path, dirs}` |
| `POST /sandbox-git/sessions/:id/import` | token | sandbox-git — import/update a host repo branch `{root, path, name?, branch?, depth?}` |
| `POST /sandbox-git/sessions/:id/export` | token | sandbox-git — export a workspace repo `{name}` → `{seq}` |
| `POST /sandbox-git/sessions/:id/apply` | token | sandbox-git — fetch an export into a host repo as a new branch `{seq, root?, path?, branch?}` (user only) |
| `GET /sandbox-git/sessions/:id/repos` | none | sandbox-git — imported repos `{roots, repos}` |
| `GET /code-exec/health` | none | code-exec — sandbox health `{ok, problems, warnings}` |
| `GET /code-exec/file?session&path&token=` | query | code-exec — a file from the session's workspace (CSP `sandbox`, nosniff, traversal/symlink-safe, 10 MB) |
| `POST /ui-web/import` `{conversations}` | token | ui-web — turn old chats into sessions |
| `POST /config/mounts/:id` `{approve?: [{path, mode?}], deny?: [{path}], revoke?: [path] \| "all"}` | token | approve, deny or revoke folders a plugin asks for (`plugins.approvedMounts`; only requested paths, never wider than requested, never `/` or the data dir). `deny` records the answer in `plugins.deniedMounts` (nothing is mounted either way; the request modal stops asking; approving later clears it) → `{approved, mounts, restartNeeded}`. `GET /config` lists them per plugin as `mounts: [{path, mode, source, approved, refused?, denied?}]` |
| `GET /fs-attach/roots`, `GET /fs-attach/complete?prefix=` | token | fs-attach — configured roots / path candidates `{items:[{path, dir}]}` (only inside the roots) |
| `POST /fs-attach/attach` `{path, session?}` | token | fs-attach — store a file from a root as a blob → `{blob, name, size, mime, path}`; logs `fs-attach.attached` when `session` is given |

## Example
```bash
TOKEN=$(curl -s localhost:8787/api/hello | jq -r .token)            # reads need no token, writes do
ID=$(curl -s -X POST localhost:8787/api/sessions -H "x-harness-token: $TOKEN" \
       -H 'content-type: application/json' -d '{"title":"demo"}' | jq -r .id)
curl -s -X POST localhost:8787/api/agent-loop/sessions/$ID/message -H "x-harness-token: $TOKEN" \
     -H 'content-type: application/json' -d '{"text":"hello"}'      # 202 {"seq":2}
curl -N localhost:8787/api/sessions/$ID/stream                      # server-sent events
```

## Configuration

All need the token. They edit `harness.config.json` (atomically; keys outside the schemas are kept) and `<home>/harness.env` (mode 0600; file values win over the shell environment). Changes apply after a restart.

| route | does |
|---|---|
| `GET /config` | `{writable, restartable, restartNeeded, sandboxRestartable, configPath, envPath, locations: {config, env: {path, source: shell\|file\|default, default, variable}}, pluginsFromEnv, enabledListed, plugins: [{id, description, status, error, enabled, default, requires: [{name, range}], optional, provides: [{name, version}], engines, problems, confirmDisable, reload, fields, schemaErrors, config, effective}], kernelVersion, envFields: [{plugin, section, key, type, default?, …}], env: {KEY: {source: file\|shell\|default\|unset, set, shell, value}}}`. `section` is the Config-tab section (kernel vars: their `group`; plugin vars: `settings.section`, else the plugin id); `source: default` = set nowhere, `value` is the declared default. Secret values are masked |
| `PUT /config/plugins/:id` | `{values: {key: value \| null}}` (null unsets) or `{config: {...}}` (whole object) → validated against the plugin's `settings.fields`; 400 `{errors}` → `{ok, config, restartNeeded, sandboxRestart}`. When every changed field has `apply: live\|sandbox` and the plugin registered `settings.onChange`, the change is applied at once (`restartNeeded: false`); `sandboxRestart: true` when running sandboxes keep old settings until restarted |
| `GET /config/plan?id=&enabled=true\|false` | what else changes: `{enable: [ids], disable: [ids], problems: [], confirm: message\|null}` (kernel/deps.js) |
| `PUT /config/enabled` | `{id, enabled, cascade?, confirmed?}` → writes `plugins.enabled` (materialized from the defaults on first use). With `cascade` the plan's dependencies/dependents change too. A plugin with `settings.confirmDisable` answers 409 `{confirm}` until `confirmed: true` → `{changed, warnings}` |
| `PUT /config/locations` | `{config?, env?: path \| null, copy?}` → choose the config / env file (null: the default). Written to `<home>/locations.json` and used from the next restart (`configPath`/`envPath` are the files in use, `locations` the ones the next start uses). `copy` copies the current file to a new path that does not exist yet. 409 when the shell sets it (`HARNESS_CONFIG`, `HARNESS_ENV_FILE`); 501 without the host |
| `PUT /config/env` | `{set: {KEY: "value"}, unset: ["KEY"]}` → writes the env file |
| `POST /config/sandbox/restart` | kills every running sandbox container (files kept; busy ones skipped) through the sandbox service's optional `restartAll()`; they start again with current settings on next use → `{ok, restarted}`. 404 when the backend has no `restartAll` |
| `POST /config/restart` | stops every plugin and starts a fresh kernel in the same process (kernel/host.js), re-reading both files. The API token changes, so clients reload. 501 when the kernel was not started by the host |

Without a config file (a kernel created with an explicit `config`, as in tests) the write routes answer 409.
