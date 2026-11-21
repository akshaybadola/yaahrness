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
| `permissions` | `["http:root"]` allows `k.http.mountRoot`; `["llm"]` allows a process plugin's `llm.complete` |
| `settings` | `{fields?: Field[], env?: Field[], reload?: 'kernel'\|'page', confirmDisable?: string}`: the plugin's settings for the web UI's Configuration editor (see below). `fields` describe keys of `plugins.config[id]`; `env` describe environment variables it reads (stored in `<home>/harness.env`). `reload: 'page'` also reloads the browser after a restart (UI plugins) |
| `default` | `false` = not enabled unless listed in config |

Enabling: `harness.config.json` → `{ "pluginDirs": ["examples/plugins"], "plugins": { "enabled": ["a","b"], "config": { "<id>": {…} } } }`
or env `HARNESS_PLUGINS=a,b`. No `enabled` list = every discovered plugin except `default:false`.
Load order is a topological sort over `requires`/`optional`; a failing plugin is rolled back (its tools, routes,
policies, subscriptions… are removed) and reported as `status:"failed"` with its error.

## The kernel object `k`

```
k.id  k.config  k.root  k.home  k.dataDir  k.env(name)  k.kernelVersion  k.logger(...)
```
`k.dataDir` is `<home>/plugins/<id>/` (created on first access): the plugin's private persistent folder.
`k.config` is `plugins.config[<id>]` from `harness.config.json`.

### Log — `k.log` (the only durable state; see EVENTS.md)
| call | does |
|---|---|
| `append(session, kind, payload, {actor})` | appends one JSONL line (fsync) and returns the event. `actor` defaults to the plugin id |
| `read(session, {since, kinds})` | this session's **own** events |
| `readAll(session)` | events along the branch (a fork's inherited prefix + its own) |
| `latest(session, kind)` | newest event of a kind, or `null` |
| `create({title})`, `open(id)`, `list()`, `fork(id, atSeq, {title})` | session management |
| `blobs.put(bufOrString)`, `.get(sha)`, `.getText(sha)`, `.putDataUrl(url)`, `.getDataUrl({blob,mime})` | content-addressed blob store (large outputs, images) |

Kinds are open (`^[a-z][\w.:-]*$`); plugins must namespace their own (`x.egress`, `myplugin.thing`). Core kinds are listed in EVENTS.md.

### Events — `k.events`
| call | does |
|---|---|
| `on(kind \| '*', fn)` → off | called **after** the event is persisted, asynchronously; exceptions are caught and logged |
| `emit(session, type, data)` | **ephemeral** event: delivered to SSE clients, never persisted, never in model context (live deltas, tool progress, run state) |
| `onEphemeral(fn)` → off | subscribe to ephemeral events |
| `settings.effective(fn)` | report the config the plugin runs with (env and defaults applied); `fn()` returns a plain object. The configuration editor uses it for placeholders and as the starting point of "Edit as JSON" |
| `acceptUser(kind, {validate?})` | let UIs append events of `kind` (must be `<plugin id>.<name>`, one owner per kind) through `POST /api/sessions/:id/events`; `validate(payload)` throws to reject with a 400. Listed in `/api/hello` under `contributions.userEvents` |

### Tools — `k.tools`
```js
k.tools.register({
  name, description, parameters /* JSON schema subset */, tier: 'READ' | 'ACT' | 'APPROVE', timeoutMs?,
  async run(args, ctx) { return { content, isError?, data?, aborted? } }   // or just a string
})
k.tools.list()
await k.tools.dispatch(session, { id, name, args, argsError? }, { actor?, signal? })   // → logged tool_result payload
```
`ctx` = `{ session, callId, signal, actor, emit({stream,text}), kernel }`. `content` is what the **model** sees (truncated at
16 000 chars; the full text goes to a blob, referenced by `full_ref`); `data` is for the UI/audit only.

**Dispatch always does**, in this order, all of it logged: `tool_call` → arg validation → policy chain → (approval) → run → `tool_result`.
Tier semantics, enforced in the dispatcher (a plugin cannot opt out):
- `READ` runs unless a policy denies.
- `ACT` runs unless a policy denies or asks for approval.
- `APPROVE` **always** pauses for a human, whatever the policies say.

### Policy — `k.policy.add({ id, check })`
`check({ session, call, spec, actor, kernel })` → `'allow'` | `{ deny: reason }` | `{ approve: reason }` (sync or async). Any `deny` wins; any `approve`
triggers the approval flow (`approval_request` event → a human answers via `POST /api/approvals/:callId` → `approval` event). A throwing policy denies.

### Context — `k.context.add({ id, system(session) → string, requiresTools?, order? })`
Fragments appended to the system prompt by the agent loop (and logged as a `system` event, so the model's context stays reproducible from the log).

### Services — `k.services`
`provide(name, impl)`, `get(name)` (throws if absent), `optional(name)` (null if absent), `has(name)`. Contracts of the shipped services:
`llm` (plugins/llm), `agent` (plugins/agent-loop), `sandbox` (SANDBOX_CONTRACT.md), `egress` (plugins/sandbox-egress).

### HTTP — `k.http`
`route(method, path, handler, {auth})` mounts `/api/<id><path>`; `path` may contain `:params`. Handler: `(req, res, { params, query, json(), kernel })`.
`auth`: `'token'` (default for non-GET: header `x-harness-token`), `'query'` (header or `?token=`; for URLs used in `<img src>`), `'none'` (default for GET).
All routes sit behind the kernel's Host/Origin/Sec-Fetch-Site guard. `mountRoot(handler)` (permission `http:root`) serves the app at `/` in standalone mode.

### Extension points & assets
`k.contribute(point, data)` publishes data under a named extension point (`GET /api/contributions?point=…`); `k.assets(relDir)` serves
`<plugin>/<relDir>/*.{js,mjs,css,json,svg,png}` at `/api/assets/<id>/<file>`. Shipped point: `ui.renderer` (UI_CONTRACT.md).

### Lifecycle — `k.lifecycle.on(name, fn)`; `k.onStop(fn)`
Hooks: `session.deleted(sessionId)` (awaited before the log is removed), `session.forked(parentId, childId)`. `onStop` runs at shutdown.

## Failure and trust model
- Node plugins run **in the kernel process with full privileges**: only install plugins you trust. Process plugins get a minimal environment (no API keys) and a JSON-lines pipe.
- Plugins can never lower a tool's tier, skip the dispatcher, or edit past log lines (append-only API).
- A crash in a subscriber, policy or tool is contained and logged; the dispatcher turns it into an error `tool_result`.

## Settings schema (`settings` in plugin.json)

The Configuration editor (web UI → ⚙ Configuration) builds forms from these schemas, so a new plugin is configurable from the UI with nothing more than its manifest.
`GET /api/config` returns them; `PUT /api/config/plugins/:id` validates against them before writing `harness.config.json`.

A field is `{key, type, label?, help?, placeholder?, default?, values?, min?, max?, item?, fields?, required?, group?}`:

| type | value | editor |
|---|---|---|
| `string`, `text`, `secret` | string (`secret` is masked on read and never sent back) | input / textarea / password |
| `integer`, `number` | number (`min`, `max`) | number input |
| `boolean` | true / false | checkbox |
| `enum` | one of `values` | select |
| `csv` | comma-separated string | tag list |
| `list` | array of `item` (a field without `key`) | repeatable rows |
| `object` | object with sub-`fields` | nested form |
| `json` | anything | JSON textarea |

`key` may be a dot path (`limits.judge`). An unset value means "use the plugin's default"; keys not in the schema are kept as they are.
Env fields hold strings whatever their `type`; the type only picks the editor. Every change needs a kernel restart (`POST /api/config/restart`, a button in the editor).

Example:
```json
"settings": {
  "fields": [
    { "key": "memory", "type": "string", "placeholder": "2g" },
    { "key": "network", "type": "enum", "values": ["auto", "none", "egress"] },
    { "key": "rules", "type": "list", "item": { "type": "object", "fields": [
        { "key": "path", "type": "string", "required": true },
        { "key": "access", "type": "enum", "values": ["none", "r", "rw"] } ] } }
  ],
  "env": [ { "key": "MY_API_KEY", "type": "secret", "group": "My service" } ]
}
```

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
