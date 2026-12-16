# Plugin contract (Node, in-process)

A plugin is a folder containing `plugin.json` and an entry module. The kernel never imports a plugin's
internals; the **only** way a plugin touches the system is the object `k` passed to `setup(k)`.
Everything a plugin does through `k` is recorded and shown by `GET /api/hello` (`plugins[].contributions`),
and every plugin's README must list it (a test enforces that).

## `plugin.json`

| field | meaning |
|---|---|
| `id` | `^[a-z][a-z0-9-]{0,40}$`, unique. Also the URL prefix of its HTTP routes (`/api/<id>/…`). Reserved: `sessions approvals blobs stream hello contributions assets` |
| `version`, `description` | informational |
| `runtime` | `"node"` (default) or `"process"` (see PLUGIN_PROTOCOL.md) |
| `entry` | node: module with a default export `{ setup(k), teardown?() }` or just `setup(k)`; default `index.js` |
| `command` | process: argv array, run with the plugin folder as cwd |
| `requires` | service names that must be provided by another **enabled** plugin, else this plugin fails to load |
| `optional` | service names to load *after* if present (use `k.services.optional(name)`) |
| `provides` | service names this plugin will provide; loading fails if `setup` does not call `services.provide` for each |
| `serviceMethods` | per provided service, the methods an out-of-process plugin (plugin host, process plugin) may call, and where the call's session id is: `{"sandbox": {"exec": {"session": "0.session"}, "readFile": {"session": 0}, "capabilities": {}}}` (argument index, or `"<index>.<field>"`). The kernel checks that session against the caller's (`sessions` below). Unlisted methods and plain values never leave the kernel; a service without an entry offers nothing out of process. In-process callers get the service itself |
| `capabilities` | what the plugin may use (see **Capabilities** below). Checked on every `k` call |
| `permissions` | legacy: `["http:root"]` = `capabilities.http.root`; `["llm"]` = `capabilities.llm` |
| `settings` | `{section?: string, sectionOrder?: number, fields?: Field[], env?: Field[], reload?: 'kernel'\|'page', confirmDisable?: string}`: the plugin's settings for the web UI's Settings dialog (see "Settings schema" below). `fields` are the plugin's options, keys of `plugins.config[id]`; a field's `env` names the shell variable that overrides it (the kernel applies it to `k.config` and `k.env(NAME)`: the plugin reads no environment itself; `envScale` multiplies a numeric one, e.g. minutes → ms). `env` lists process variables only: names some process must find in its environment (a process plugin's cloud credentials), held under the config file's `env:` and exported to the kernel's environment. Everything is in the one config file (`harness.config.yaml`); default < file < shell. `section` puts all the plugin's options in that Config tab section (an existing one such as `Provider` or `Sandbox`, or a new name; `sectionOrder` orders plugins sharing one, lower first); without it they are in its Plugins card. `reload: 'page'` also reloads the browser after a restart (UI plugins). A field may declare `apply: 'live'` (takes effect when saved) or `apply: 'sandbox'` (takes effect for sandbox containers started after saving; the editor offers "Restart sandbox"); with `settings.onChange` registered, a save that only changes such fields needs no kernel restart. Without `apply` a field needs a restart |
| `toolsets` | `{"<id>": "about"}`: named slices of the plugin's tools (`^[a-z][a-z0-9-]{0,31}$`, `about` at most 200 characters, 32 at most). A tool registers with `toolset: "<id>"` and a context block may carry `toolset` or `playbook`; a toolset a tool or block names must be declared here. A chat can switch each one off (`agent-loop.plugins` `disabledToolsets`) and a mode selects among them (agent-loop `modes`). They decide what the model is **shown**, not what it may do: policies and approvals judge every call. Invalid entries are dropped with a warning in the kernel log |
| `modes` | `{"<id>": {when, toolsets, playbook?, tiers?, callBudget?}}`: modes the plugin suggests for agent-loop's `modes` setting (used only for ids the operator's config does not define, and only when the config names a `default`). A suggestion may name only this plugin's own toolsets (`"base"` = `<id>.base`) and playbook, and cannot turn another plugin off (`off` is for the operator's config); entries that do are dropped with a warning. `tiers` (a non-empty list of `READ`, `ACT`, `APPROVE`) keeps only tools of those tiers in the mode (`["READ"]` = read-only), and `callBudget` (1-200) limits the tool calls per user message, after which only `ask_user` is offered; both only narrow, so suggestions may set them |
| `default` | `false` = not enabled unless listed in config |
| `network` | `"host"`: the plugin needs the machine's own network (it listens, or connects around the egress proxy). Confined plugins otherwise get an empty network namespace and reach the egress proxy only (`capabilities.net`). The multi-user gateway refuses `"host"` plugins in a profile unless they are the harness's own; `confine.require: "strict"` too. Any other value fails discovery |
| `tenancy` | `"user"` (may run in a user's managed kernel behind the multi-user gateway) or `"operator"` (host folders, messaging, the operator's own tools: only in the operator's kernel). Unset counts as operator in a managed kernel, which does not load such a plugin; the gateway refuses it in profiles (docs/MANAGED_MODE.md). Any other value fails discovery |

Enabling: `harness.config.yaml` → `{ "pluginDirs": ["examples/plugins"], "plugins": { "enabled": ["a","b"], "config": { "<id>": {…} } } }` (shown as JSON)
or env `HARNESS_PLUGINS=a,b`. No `enabled` list = every discovered plugin except `default:false`.
Load order is a topological sort over `requires`/`optional`; a failing plugin is rolled back (its tools, routes,
policies, subscriptions… are removed) and reported as `status:"failed"` with its error.

## The kernel object `k`

```
k.id  k.config  k.root  k.home  k.configPath  k.dataDir  k.env(name)  k.kernelVersion  k.managed  k.logger(...)

`k.configPath` is the config file in use (null without one; Node plugins). A plugin that hands host folders to a sandbox
refuses the ones `refusedFolder(p, {home: k.home, configPath: k.configPath})` (sdk/roots.ts) names: the harness data
dir, anything holding it, and the config file. `k.logger(...)` logs at info; `k.logger.debug/info/warn/error(...)` at a level. Pass objects for key=value fields and
errors as they are (their cause chain and a hint are written). Lines go to stderr, `<home>/logs/harness.log` and
`GET /api/logs`; level from `HARNESS_LOG_LEVEL` or kernel config `log.level`. Every environment variable a plugin reads must be declared: as a field's `env` (an option the shell may override), or in its `settings.env` (`{key, type, group?, help, default?, placeholder?}`: a process variable). `default` = the value the code uses when the option is set nowhere, shown with a "default" badge. A shell variable belongs to one option: a second claim, by another plugin or the same one, is dropped with a warning. Reading `process.env` behind the kernel's back works but is invisible to Settings: declare the field instead. In this repo `tests/env-declared.test.mjs` fails on an undeclared one. (An older manifest's `settings.env` entry with a `path` is read as a field `{key: path, env: key}`, with a deprecation warning.) Debug lines always also go to
`<home>/logs/kernel.log` (file only), so log start-up detail at debug.
```
`k.managed` is true when the kernel runs managed (behind the gateway; the operator owns the configuration): a plugin that lets a user-posted setting widen something the operator set (workspace limits) refuses it then.
`k.dataDir` is `<home>/plugins/<id>/` (created on first access): the plugin's private persistent folder.
`k.config` is `plugins.config[<id>]` from the config file, with the shell overrides of the plugin's options applied (kernel/options.ts).

### Log — `k.log` (the only durable state; see EVENTS.md)
| call | does |
|---|---|
| `append(session, kind, payload, {actor})` | appends one JSONL line (fsync) and returns the event. `actor` is the plugin id unless the plugin may act as another (`events.actor`); the kernel stamps `origin: <plugin id>`. `session`, `approval`, `approval_request` are kernel-only; `user`, `assistant`, `tool_call`, `tool_result`, `llm_call` need a literal `events.append` entry (Capabilities below) |
| `read(session, {since, kinds})` | this session's **own** events |
| `readAll(session)` | events along the branch (a fork's inherited prefix + its own) |
| `latest(session, kind)` | newest event of a kind, or `null` |
| `create({title, meta?})`, `open(id)`, `list()`, `fork(id, atSeq, {title})` | session management (`list()`: the sessions this plugin may reach; a fork is the forking plugin's own). `meta: {feed: true}` makes a **feed**: a session plugins write to (event streams, notifications) that the UI lists apart from chats, without a composer. A `meta` event `{feed: true\|false}` changes it later (needs `events.append` `meta`); `list()` entries carry `feed` |
| `blobs.put(bufOrString)`, `.get(sha)`, `.getText(sha)`, `.putDataUrl(url)`, `.getDataUrl({blob,mime})` | content-addressed blob store (large outputs, images). In a plugin host `put`, `get`, `getText` and `has` return Promises (capability `blobs`): write `await k.log.blobs.put(…)` and it works in both runtimes |

Kinds are open (`^[a-z][\w.:-]*$`); plugins must namespace their own (`x.egress`, `myplugin.thing`). Core kinds are listed in EVENTS.md.

### Events — `k.events`
| call | does |
|---|---|
| `on(kind \| '*', fn)` → off | called **after** the event is persisted, asynchronously; exceptions are caught and logged |
| `emit(session, type, data)` | **ephemeral** event: delivered to SSE clients, never persisted, never in model context (live deltas, tool progress, run state) |
| `onEphemeral(fn)` → off | subscribe to ephemeral events of every session (capability `inspect: ["ephemeral"]`) |
| `settings.effective(fn)` | report the config the plugin runs with (env and defaults applied); `fn()` returns a plain object. The configuration editor uses it for placeholders and as the starting point of "Edit as JSON" |
| `settings.onChange(fn)` | apply a saved config without a restart: `fn(config)` (may be async) gets the plugin's new saved config when every changed field has `apply: 'live'\|'sandbox'`; a throw falls back to "restart needed". Node plugins (in-process or in a plugin host) |
| `acceptUser(kind, {validate?})` | let UIs append events of `kind` (must be `<plugin id>.<name>`, one owner per kind) through `POST /api/sessions/:id/events`; `validate(payload)` throws to reject with a 400. Listed in `/api/hello` under `contributions.userEvents` |

### Approvals — `k.approvals`
| call | does |
|---|---|
| `grant(session, {tool, reason?})` | "always allow" `tool` in a session **this plugin created** (e.g. sandbox-console's console session). The kernel writes the `approval` event (actor `kernel`, `payload.by` = plugin); null when already granted. Needs `approvals.grant` (glob list of tool names); outside the kernel process also an operator grant. The approvals and guard plugins honour only kernel-written grants |

### Tools — `k.tools`
```js
k.tools.register({
  name, description, parameters /* JSON schema subset */, tier: 'READ' | 'ACT' | 'APPROVE', timeoutMs?, toolset?,
  async run(args, ctx) { return { content, isError?, data?, aborted? } }   // or just a string
})
k.tools.list()        // [{name, description, parameters, tier, owner, toolset?}]
k.tools.toolsets()    // [{plugin, id, about}]: what running plugins declare in `toolsets` (capability inspect: "tools")
k.tools.modeSuggestions()   // [{id, modes}]: the raw `modes` of running plugins' manifests (agent-loop validates them with cleanModes)
await k.tools.dispatch(session, { id, name, args, argsError? }, { actor?, signal? })   // → logged tool_result payload: {call_id, ok, content, denied?, aborted?} (sdk DispatchResult; no isError)
```
`private: true` in a spec makes a user-only entry point of the plugin (the sandbox console's tools):
`k.tools.list()` leaves it out (so no agent's tool list has it; `list({all: true})` includes it) and the
dispatcher refuses it, logged and `denied`, unless the dispatching actor is the owning plugin itself
(agent-loop, the scheduler and other plugins cannot run it, whatever the policies say).

`envelope: {check?, pin?, validate?, timeoutMs?}` in a spec says how a mandate (SECURITY.md finding R) may cover calls of the tool, for a tool whose arguments need more than a schema. `check(envelope, args, ctx)` gets the rule's `envelope` as the user approved it, the call's arguments and `ctx = {session, tool, rule, mandate: {id, commit, approvedAt}, pinned}`, and returns `true`, `{ok: true, cost?}` (`cost`: calls it counts as, default 1), `{ok: false, reason}` or a reason string; anything else, a throw or more than 5 s means "ask". `pin(envelope, {session, mandate, commit})` runs when the user approves (`commit`: the mandate's commit rule) and its result comes back as `ctx.pinned` (e.g. the deployed commit); a throw refuses the approval. `check` and `pin` get 5 s, or `timeoutMs` (at most 30 s) when a check has to ask a VM. `validate(envelope)` returns a reason to refuse a malformed envelope when it is proposed. All three may be functions of an out-of-process plugin. A tool without `check` is covered only by a rule whose `envelope.args` schema pins its arguments.

A call with `unavailable: reason` is logged and refused with `reason` as the error result, without validation, policies or running (the agent loop uses it for tools of plugins switched off for the session).
`ctx` = `{ session, callId, signal, actor, emit({stream,text}), kernel }`. `content` is what the **model** sees (truncated at
16 000 chars; the full text goes to a blob, referenced by `full_ref`); `data` is for the UI/audit only.

**Dispatch always does**, in this order, all of it logged: `tool_call` → arg validation → policy chain → (approval) → run → `tool_result`.
Tier semantics, enforced in the dispatcher (a plugin cannot opt out):
- `READ` runs unless a policy denies.
- `ACT` runs unless a policy denies or asks for approval.
- `APPROVE` **always** pauses for a human, whatever the policies say. A policy that returns `{approve: reason}` for it only replaces the generic reason shown on the card (the scheduler shows the next run times this way).

### Policy — `k.policy.add({ id, check })`
`check({ session, call, spec, actor, kernel })` → `'allow'` | `{ deny: reason }` | `{ approve: reason }` (sync or async). Any `deny` wins; any `approve`
triggers the approval flow (`approval_request` event → a human answers via `POST /api/approvals/:callId` → `approval` event). A throwing policy denies.

### Context — `k.context.add({ id, system(session) → string, requiresTools?, order?, toolset?, playbook? })`
Fragments appended to the system prompt by the agent loop (and logged as a `system` event, so the model's context stays reproducible from the log).
`k.context.collect(session, {tools})` → `[{id, plugin, text, toolset?, playbook?}]`; `k.context.list()` → `[{id, plugin, order, requiresTools, toolset?, playbook?}]` without evaluating them. `toolset` (declared in the manifest) shows the block only while that toolset is offered in the chat; `playbook` (`^[a-z][a-z0-9-]{0,31}$`) shows it only while the chat's mode names `<plugin>.<playbook>` (text over 8000 characters is cut). The agent loop leaves out blocks of plugins switched off for the session (`agent-loop.plugins`).

### Services — `k.services`
`provide(name, impl)`, `get(name)` (throws if absent), `optional(name)` (null if absent), `has(name)`. Contracts of the shipped services:
`llm` (plugins/llm), `agent` (plugins/agent-loop), `sandbox` (SANDBOX_CONTRACT.md), `egress` (plugins/sandbox-egress),
`slots` (plugins/slots: limits on concurrent things such as running sandboxes; `SlotsService` in sdk/services.ts).
Any service may implement an optional `busy()` → `string[]` (what it is doing now, one line each:
agent-loop's turns, the scheduler's running jobs, sandbox-podman's commands and terminals). A
managed kernel's `GET /managed/busy` collects them so the gateway never stops it mid-work
(docs/MANAGED_MODE.md); one that throws or takes over 2 s counts as busy, so through a plugin host list
`busy` in `serviceMethods` only when the plugin implements it.

### HTTP — `k.http`
`route(method, path, handler, {auth})` mounts `/api/<id><path>`; `path` may contain `:params`. Handler: `(req, res, { params, query, json(), kernel })`.
`auth`: `'token'` (default for every method, GETs included: header `x-harness-token` or the browser's sign-in cookie), `'query'` (also `?token=`; avoid it, URLs leak, and browsers send the cookie with `<img src>` anyway), `'none'` (public: anyone who reaches the port).
All routes sit behind the kernel's Host/Origin/Sec-Fetch-Site guard. `mountRoot(handler)` (permission `http:root`) serves the app at `/` in standalone mode.

### Extension points & assets
`k.contribute(point, data)` publishes data under a named extension point (`GET /api/contributions?point=…`); `k.assets(relDir)` serves
`<plugin>/<relDir>/*.{js,mjs,css,json,svg,png}` at `/api/assets/<id>/<file>`. `relDir` must resolve (realpath, symlinks too) inside the plugin's folder. Shipped point: `ui.renderer` (UI_CONTRACT.md).

### Lifecycle — `k.lifecycle.on(name, fn)`; `k.onStop(fn)`
Hooks: `session.deleted(sessionId)` (awaited before the log is removed; also for archived chats), `session.archived(sessionId)` (awaited before the log moves to `sessions/archive/`: stop work, keep files), `session.restored(sessionId)` (after it is live again), `session.forked(parentId, childId)`. `onStop` runs at shutdown.

## Capabilities (`capabilities` in plugin.json)
Everything a plugin does through `k` is checked against its declaration and recorded per plugin:
`GET /api/plugins/:id/capabilities` → `{mode, declared, used: {cap: {value: count}}, denied: [...], unused, policy}`.
Lists take globs (`"*"`, `"trainer.*"`, `"fs_*"`).

| key | gates |
|---|---|
| `events.append` / `events.subscribe` / `events.emit` / `events.user` | `k.log.append` kinds / `k.events.on` kinds / `k.events.emit` types / `k.events.acceptUser` kinds. Trusted kinds (`user`, `assistant`, `tool_call`, `tool_result`, `llm_call`) only when listed literally (strict, below) |
| `events.actor` | other actors the plugin may record for its events and tool calls (`opts.actor`), listed literally (strict): e.g. `["user", "agent"]`. Without it every event and call is attributed to the plugin id |
| `approvals.grant` | tool names (globs) `k.approvals.grant` may "always allow" in the plugin's own sessions (strict) |
| `sessions` | `"read"` (`log.read/readAll/latest/list/open`), `"create"`, `"fork"`, `"all"`. **Scope:** a plugin reaches (reads, appends to, emits into, dispatches tools in, forks, collects context of, `llm.complete` into) only the sessions it created and those it was pointed at in this run: one of its tools ran there, its policy judged a call there, its context block was rendered for it, it was handed an event of it (`events.on`), or a signed-in request to one of its routes named it in the path or query (not the body). `"all"` reaches every session; outside the kernel process it also needs `plugins.grants.<id>.sessions: ["all"]`. Reach lasts across restarts for sessions holding an event the plugin wrote or dispatched (`origin`) or a call to its tools, and for sessions the user named in its route URLs (revocable; SECURITY.md); the operator may grant single session ids in `plugins.grants.<id>.sessions`. `"list"`: `log.list()` returns summaries of every session (content still needs reach). `log.read(s, {kinds})` / `log.latest(s, kind)` for kinds the plugin subscribes to (not `'*'`) need no reach. Other sessions throw (`mode: "warn"`: recorded only). Unknown ids pass to the call. Clients put a session a route acts on in its URL, not only the body |
| `inspect` | kernel-wide state it may read: `"tools"` (`tools.list`), `"context"` (`context.collect`/`list`: every plugin's prompt blocks), `"ephemeral"` (`events.onEphemeral`) |
| `tools.register` / `tools.dispatch` | tool names it registers / dispatches |
| `policy`, `context`, `assets` | booleans |
| `http.routes`, `http.root` | booleans |
| `contribute`, `lifecycle` | extension points / hook names |
| `secrets` | env names readable with `k.env()`; out-of-process plugins receive only these variables. The plugin's own variables (`settings.env` keys and its fields' `env`) are always included. Out of process, a name the kernel or another plugin also declares (e.g. `ANTHROPIC_API_KEY`, declared by `llm`) is withheld unless the operator grants it: `plugins.grants.<id>.secrets` (kernel/secrets.ts; the log shows a `SECRET WITHHELD` banner) |
| `net` | hosts reachable through the kernel's egress proxy (out-of-process plugins), optionally with a port (`"api.x.com:443"`: that port only). A private or loopback address only when host **and port** are named literally (`"127.0.0.1:8001"`); the harness's own API port never |
| `fs.read` / `fs.write` | extra folders (relative to the harness root, `~` allowed) a plugin host or a confined process plugin may read / write besides its own folder and data dir (Node `--permission` / bwrap binds). Granted only once the user approves them (`plugins.approvedMounts`, Settings → Plugins → Folder access) or the operator grants them (`plugins.grants`) |
| `llm` | `llm.complete` for out-of-process plugins |
| `blobs` | `k.log.blobs` (in-process too), and out-of-process plugins store and read bytes in the blob store (`k.log.blobs` in a plugin host; `blobs.put`, `blobs.get`, `blobs.begin/write/commit/abort` for process plugins, PLUGIN_PROTOCOL.md) |
| `exec` | the plugin starts processes or workers (a plugin host gets `--allow-child-process`/`--allow-worker`; its children run inside the host's bwrap sandbox, not under Node's permission model; `npm run bundle` lints for it) |

Operators can extend a declaration without editing the plugin: kernel config `plugins.grants.<id>` (same shape as
`capabilities`; lists are united). Grants are shown in the report.
Services are declared by `requires`/`optional` (may use) and `provides` (may publish).
**Strict capabilities** (`events.actor`, `approvals.grant`, trusted kinds in `events.append`) ignore `undeclared` and
`mode: "warn"`: they need an explicit entry, and a plugin that does not run in-process needs that entry in
`plugins.grants.<id>` as well, not only in its own manifest (SECURITY.md, "What a plugin may write and claim").
Kernel config `"capabilities": {"mode": "enforce"|"warn", "undeclared": "deny"|"warn"|"allow"}`: a declared plugin's
undeclared use throws (`enforce`, default) or is only recorded (`warn`). A plugin without a `capabilities` block fails
to load (`undeclared: "deny"`, default; declare `"capabilities": {}` for a plugin that uses nothing), or is allowed and
reported (`warn`), or allowed silently (`allow`). Unknown values for either key stop the kernel.

## Where a plugin runs (runtime)
Rule of thumb (DESIGN.md): a plugin that can do without `k` is a process plugin (any runtime, its own
repo); one that needs `k` is a core plugin in the harness's `plugins/`, run in-process. Core plugins
import nothing from outside their folder except the kernel API they are given (their own helpers,
their own npm dependencies in the root `package.json`), and stay async-safe.
Chosen by the operator, never silently: kernel config `plugins.trusted` (folders, default the harness's own `plugins/`)
and `plugins.runtime` (`{"<id>": "inproc" | "host:<group>"}`). Only plugins **directly** in a trusted folder run
in-process: `plugins/trainer/harness/plugins/x` is not trusted because `plugins/` is (list that folder in
`plugins.trusted` to trust it). The kernel warns at start for every in-process plugin outside the harness's own
`plugins/` folder. Copying an external plugin into `plugins/` makes it in-process. `plugins.confine.require: "strict"`
refuses in-process plugins from anywhere else (SECURITY.md).

| mode | for | isolation |
|---|---|---|
| `inproc` | Node plugins in trusted folders (default there) or listed | none: full kernel privileges; capability checks are accountability, not security |
| `host:<group>` | Node plugins elsewhere (default `host:<id>`) or listed | separate Node process per group under bwrap (its members' folders only, no network unless a member declares `net`, no nested user namespaces; `plugins.confine`), env limited to declared secrets, Node `--permission` inside (read: plugin folders, `node_modules`; write: data dirs; no child processes/workers unless a member declares `exec`), HTTP via the egress proxy |
| `process` | `runtime: "process"` manifests (any language) | separate process: env limited to declared secrets, egress proxy; under bwrap when it works (`plugins.confine`, SECURITY.md): only its folders, data dir and declared `fs`/`mounts`, no network unless it declares `net`. Unconfined it reads anything the kernel's user can |

Plugins in one host group share a process (and can reach each other): group only plugins that trust each other.
The egress proxy is honoured by standard HTTP clients; without a network namespace it is not a sandbox.

**Writing async-safe plugins** (the same code runs `inproc` and in a host): `await` every `k` call that returns data
(`services.get/optional/has`, `log.*`, `tools.list/dispatch`, `context.collect`) and every service method; registrations
may be awaited too (in a host, setup errors surface there). In a host, tool `run` gets `{session, callId, actor, signal,
emit}`, policies get `{session, call, spec, actor}` (in-process also `settingsOf(owner)`: a plugin's effective settings; never the kernel), HTTP handlers get a buffered request (`ctx.json()`) and a small
response object (no streaming), `settings.effective(fn)` is a snapshot, `events.onEphemeral`/`http.mountRoot`/`log.open`
are unavailable, and `k.llm.complete(...)` replaces streaming from the `llm` service. `k.remote` is `true` in a host.

## Failure and trust model
- `inproc` Node plugins run **in the kernel process with full privileges**: only trust plugins you have read. Hosted and process plugins get a minimal environment (only declared secrets) and talk to the kernel over a pipe; their filesystem limits are described per runtime in SECURITY.md.
- A plugin's **browser modules** run with the app's origin and its sign-in cookie, whatever runtime its backend uses (SECURITY.md, "UI token").
- Plugins can never lower a tool's tier, skip the dispatcher, or edit past log lines (append-only API).
- A crash in a subscriber, policy or tool is contained and logged; the dispatcher turns it into an error `tool_result`.

## Settings schema (`settings` in plugin.json)

The Settings dialog (web UI → ⚙ Settings) builds forms from these schemas, so a new plugin is configurable from the UI with nothing more than its manifest: in the Config tab section named by `settings.section`, else in its Plugins card. Under every field it shows where the config file holds it (`plugins.config.<id>.<key>`) and its shell variable (`env`), or "no shell variable".
`GET /api/config` returns them (secret-typed values masked, shell overrides in `shellValues`); `PUT /api/config/plugins/:id` validates against them before writing the config file.

A field is `{key, type, label?, help?, placeholder?, default?, values?, min?, max?, item?, fields?, required?, group?, env?, envScale?, apply?, handEdit?, secretKeys?}` (`group`: the box it is shown in; `handEdit`: the API refuses to write it, for settings that pick programs to run; `secretKeys`: paths inside an object/json value that hold secrets, masked like `type: "secret"`, `*` = any one key, e.g. `["*.key"]` for a map of connections):

| type | value | editor |
|---|---|---|
| `string`, `text`, `secret` | string (`secret` is masked on read and never sent back) | input / textarea / password |
| `integer`, `number` | number (`min`, `max`) | number input |
| `boolean` | true / false | checkbox |
| `enum` | one of `values` | select |
| `csv` | list of words (a comma-separated string is accepted too) | tag list |
| `list` | array of `item` (a field without `key`) | repeatable rows |
| `object` | object with sub-`fields` | nested form |
| `json` | anything | JSON textarea |

`key` may be a dot path (`limits.judge`). An unset value means "use the plugin's default"; keys not in the schema are kept as they are.
A shell variable's value is parsed by the field's type (numbers, booleans as 1/0/true/false/yes/no/on/off, lists as a JSON array or words, JSON); one that does not parse is ignored with a warning, and Settings shows it as ignored. Process variables (`settings.env`) are strings; a change to one needs a kernel restart (`POST /api/config/restart`, a button in the editor).

Example:
```json
"settings": {
  "section": "Sandbox",
  "fields": [
    { "key": "memory", "type": "string", "placeholder": "2g", "group": "Limits", "env": "MY_SANDBOX_MEMORY" },
    { "key": "idleMs", "type": "integer", "group": "Limits", "env": "MY_SANDBOX_IDLE_MIN", "envScale": 60000 },
    { "key": "network", "type": "enum", "values": ["auto", "none", "egress"] },
    { "key": "rules", "type": "list", "item": { "type": "object", "fields": [
        { "key": "path", "type": "string", "required": true },
        { "key": "access", "type": "enum", "values": ["none", "r", "rw"] } ] } }
  ],
  "env": [ { "key": "MY_CLOUD_TOKEN", "type": "secret", "help": "Read by my process plugin's SDK from its environment" } ]
}
```

## Workspaces (service `workspace`, plugins/workspace)

A plugin whose per-chat setup should be saved and reused declares `"optional": {"workspace": "^1.0.0"}`, registers a section with
`workspace.register(id, {version: ownVersion(import.meta.url), normalize, snapshot?, label?})` and reads its layer with
`layer(k.log.latest(session, '<own kind>'), workspace.resolve(session, id))` (`sdk/workspace.ts`): global config < the chat's workspace
section < the chat's own event when it is newer than the chat's last `workspace.select`. `normalize` checks and cleans a section (it runs on save
and again on every `resolve`); nothing a user could not already set in that plugin may become settable through it, and settings that decide
what runs on the host stay out. The workspace plugin lists the plugin versions it works with (`SUPPORTED`); a plugin outside its range does not
register and keeps using its own config. The service is in process only. Plugins do not write each other's `<plugin>.*` events, so a workspace is always a layer to read, never a copy.
A plugin that must save something into the chat's workspace (sandbox-egress: an approved domain) calls `workspace.amend(session, change)` (service 1.1.0, declare `^1.1.0`): it changes only the caller's own section, runs `normalize` on the result and returns `null` when the chat has no workspace, so the caller falls back to its global setting.
The workspace plugin itself may set a default workspace for new chats: it subscribes `session` and appends `workspace.select` (actor and `origin` `workspace`; `trusted()` in `plugins/workspace/index.ts` accepts only that and the UI's own pick), so managed plugins need nothing extra to follow it.

## Dependencies (`provides`, `requires`, `optional`, `engines`)

Plugins depend on **services**, not on each other, and services are versioned like packages
(semver, resolved by `kernel/deps.js` with the `semver` library):

```json
"provides": { "sandbox": "1.0.0" },
"requires": { "llm": "^1.0.0" },
"optional": { "egress": "^1.0.0" },
"engines":  { "harness": ">=0.1.0" }
```

- **Shorthand:** the array form (`"requires": ["llm"]`) still works. It means any version, and a provided service declared that way is version `1.0.0`.
- **Version numbers:** a service's version is its contract version (e.g. `SANDBOX_CONTRACT`), independent of the plugin's own version. Bump the major version when the contract breaks.
- **What fails to load:** a plugin fails, with the reason, when:
  - a required service is missing, or provided at a version outside the range;
  - an optional service is present at a version outside the range;
  - `engines.harness` does not match the kernel (package.json `version`);
  - another enabled plugin provides the same service.
- **Load order:** providers load before the plugins that use them. A failed provider fails its dependents.
- **The configuration editor** asks before a change that affects other plugins. Enabling a plugin offers to enable a provider for each unmet requirement (preferring plugins that are on by default). Disabling one offers to disable everything that would break without it. The routes are `GET /config/plan` and `PUT /config/enabled {cascade: true}`.
- **`settings.confirmDisable`** is a message shown before the plugin may be disabled. `ui-web` uses it, because the browser UI disappears; the API keeps working.
