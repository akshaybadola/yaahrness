# Out-of-process plugins (any language)

`plugin.json`: `{ "id": "my-plugin", "runtime": "process", "command": ["python3", "plugin.py"] }`. The kernel spawns the command with the plugin folder as
cwd and a **minimal environment** (`PATH`, `HOME`, `LANG`, `HARNESS_PLUGIN_ID`, `PYTHONPATH=<harness>/sdk/python`, the
secrets the manifest declares in `capabilities.secrets`, and `HTTPS_PROXY`/`HTTP_PROXY` for the egress proxy when it declares
`capabilities.net`). Python plugins can use `sdk/python/harness_plugin.py` (stdlib only) instead of the raw protocol. Protocol version **2**: UTF-8 JSON, one message per line on
stdin/stdout (JSON-RPC 2.0 shape: requests have `id`, notifications don't). stderr is shown in the kernel log. Anything non-JSON on stdout is ignored.
A working example: `examples/plugins/echo-py/plugin.py` (stdlib only).

**Confinement.** When bwrap works (kernel config `plugins.confine`, docs/SECURITY.md) the command
runs inside a bwrap sandbox: read-only system folders and the interpreter's prefix, the plugin
folder and the SDK read-only, `dataDir` read-write (and `$HOME` = `dataDir`), private `/tmp`, the
folders in `capabilities.fs.read` / `fs.write`, no network unless it declares `capabilities.net`,
and its own pid namespace. Manifest keys:
- `"confine": "required"`: never start unconfined (fails instead).
- `"mounts": {"ro": ["config:roots"], "rw": [...]}`: extra binds; `config:<key>` takes paths
  (strings or `{path}` objects) from the plugin's own config, `config-dir:<key>` the folder of a
  file path there (use it for files: a bind-mounted file goes stale when an editor replaces it). `/` and folders containing the
  harness data dir are refused.
Folders from `capabilities.fs` and `mounts` are bound only after the user approves them
(`plugins.approvedMounts`, SECURITY.md); until then they are listed in `confinement.pending` and
the plugin starts without them, so check what exists rather than assuming.
Write into the blob store through `blobs.*` below, not the filesystem.

## 1. Handshake (kernel → plugin)
```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocol":2,"id":"my-plugin","config":{},"dataDir":"/…/plugins/my-plugin","home":"/…/harness-data","userHome":"/home/alice","confinement":{"mode":"bwrap","ro":["…"],"rw":["…"],"net":false}}}
```
`userHome` is the user's real home (under bwrap `$HOME` is `dataDir`); `confinement` is how the plugin runs (`{"mode":"none","why":"…"}` when unconfined). The Python helper keeps them as `p.user_home` and `p.confinement`. Under bwrap `confinement` also has `mounts` (`[{path, mode, source}]`) and, for Python plugins, `interpreter` (`{python, version, editable: {module: path}, refused: [{path, why}], error?}`, the kernel's probe of the interpreter's import folders). On an `ImportError`, `harness_plugin.describe_import_error(e, p.confinement)` says which interpreter, where the module lives outside the sandbox and whether it is mounted.
The plugin answers within 10 s with everything it contributes:
```json
{"jsonrpc":"2.0","id":1,"result":{
  "tools":[{"name":"py_echo","description":"…","parameters":{"type":"object","properties":{…}},"tier":"READ","timeoutMs":0,"toolset":"base"}],
  "subscribe":["inject"],
  "context":[{"id":"my-plugin","text":"system-prompt fragment","requiresTools":true,"toolset":"base"}],
  "userEvents":["my-plugin.decision"],
  "effectiveConfig":{"limit":10} }}
```
`effectiveConfig` (optional) is the config the plugin runs with after defaults; the configuration editor shows it. `userEvents` kinds (must be `<plugin id>.<name>`) may be appended by a UI with `POST /api/sessions/:id/events`; subscribe to them to react. Tools register in the same registry (same tiers, validation, policy and approval flow as Node plugins). A tool's `toolset` and a context block's `toolset` / `playbook` must be declared in the manifest's `toolsets` (PLUGIN_CONTRACT.md); the block text stays fixed at `initialize`. `subscribe` kinds (or `"*"`) are delivered as notifications.
Anything else (services, policies, routes, contributions) goes through `k.call` below.

## 2. Kernel → plugin
| method | kind | params | expected reply |
|---|---|---|---|
| `tool.call` | request | `{tool, args, session, call_id}` | `{content, isError?, data?, aborted?}` (same shape as a Node tool result) |
| `envelope.check` / `envelope.pin` / `envelope.validate` | request | `{tool, envelope, args, ctx}` / `{tool, envelope, ctx: {session, mandate, commit}}` / `{tool, envelope}` | the hook's result (SECURITY.md finding R, PLUGIN_CONTRACT.md `envelope`). Sent only for a tool whose `initialize` entry has `envelope: {check: true, pin?: true, validate?: true, timeoutMs?}`; a reply that is late (5 s), an error or not `true` / `{ok: true}` leaves the call to a human |
| `tool.cancel` | notification | `{call_id, session}` | none; stop the work and return from the pending `tool.call` |
| `event` | notification | `{event}` (a persisted event of a subscribed kind) | none |
| `ready` | notification | `{}` | none; the kernel registered what `initialize` returned (calls back into the kernel are fine from here on) |
| `fn.call` | request | `{id, args}` | the return value of the plugin function behind handle `id` (see handles) |
| `shutdown` | notification | `{}` | exit (the kernel kills the process after 2 s) |

Handle requests concurrently (a tool may call back into the kernel while the kernel waits for its reply).

## 3. Plugin → kernel
| method | kind | params | result |
|---|---|---|---|
| `log.append` | request | `{session, kind, payload, actor?}` | the stored event. `actor` other than the plugin id needs `events.actor` plus an operator grant; kernel-only and trusted kinds as in PLUGIN_CONTRACT.md (`log.append`) |
| `log.read` / `log.readAll` / `log.latest` | request | `{session, since?, kinds?}` / `{session}` / `{session, kind}` | events / event / null |
| `session.list` / `session.create` | request | `{}` / `{title?, feed?}` (`feed: true`: a feed session, not a chat) | list (with `feed`) / `{id}` |
| `events.emit` | request | `{session, type, data}` | null (ephemeral event) |
| `tools.list` / `tools.dispatch` | request | `{}` / `{session, call:{id,name,args}}` | tools / the logged `tool_result` payload |
| `llm.complete` | request | `{session, messages, purpose?, provider?, model?, effort?, temperature?}` (defaults from plugin config `llm`) | `{content, usage, seq}`. Needs `capabilities.llm` (or the legacy `"permissions": ["llm"]`) in plugin.json and an enabled `llm` provider. The kernel makes the call (keys never reach the plugin) and logs one `llm_call` event in `session`. Timeout: config `llm.timeoutMs`, default 300 s |
| `blobs.put` | request | `{base64}` (≤ 16 MiB) | `{blob, size}`; needs capability `blobs`. Python: `p.put_blob(data)` |
| `blobs.get` | request | `{blob}` | `{base64, size}` or null; needs capability `blobs` |
| `blobs.begin` / `blobs.write` / `blobs.commit` / `blobs.abort` | request | `{}` / `{upload, base64}` / `{upload}` / `{upload}` | `{upload}` / `{size}` / `{blob, size}` / null: a streamed blob (hashed as it arrives; cap: kernel config `plugins.blobs.maxBytes`, default 512 MiB; idle uploads dropped after 10 min). Python: `p.put_file(path)` → `{blob, size}` |
| `k.call` | request | `{path, args}` | `k.<path>(...args)` on the plugin's own `k`, for `log.*`, `events.on/emit/acceptUser`, `tools.register/list/toolsets/dispatch`, `policy.add`, `context.add/collect`, `services.provide/get/optional/has`, `http.route`, `assets`, `contribute`, `lifecycle.on`, `onStop`, `settings.effective/onChange`, `approvals.grant`. Same capability checks as in-process; strict ones (`events.actor`, `approvals.grant`, trusted kinds) also need an operator grant (`plugins.grants.<id>`). `tools.dispatch` options: only `actor` (checked) and `meta` pass |
| `service.call` | request | `{name, method, args}` | the result of `services.get(name)[method](...args)`, for the methods the provider lists in its `serviceMethods` (PLUGIN_CONTRACT.md), with the call's session checked against the caller's. `k.call services.get` returns only those methods too |
| `fn.call` | request | `{id, args}` | call a kernel-side function handle |
| `tool.progress` | notification | `{session, call_id, stream, text}` | none (shown live in the tool card) |
| `log` | notification | `{message, level?}` | none (kernel log; level `debug`/`info`/`warn`/`error`, default `info`). The Python helper has `p.debug/log/warn/error`, and `describe(exc)` for cause chains and hints |

## 4. Function handles
Any function inside params or results travels as `{"$fn": "<id>"}` (ids are opaque strings chosen by the side that owns the
function). The receiver calls it with `fn.call {id, args}` and gets its return value. Example: register a notify sender from
Python with `service.call {"name":"notify","method":"addSender","args":[{"$fn":"py:1"}]}`; the kernel later sends
`fn.call {"id":"py:1","args":[{"level":"warn","title":"…"}]}`. Policies, tool `run`, HTTP handlers and context `system`
passed through `k.call` receive plain data only (no kernel objects); HTTP handlers receive `{method, url, headers, params, query, body}` and return `{status, headers, body}` (JSON, or a string), or `{status, headers, bodyBase64}` for binary content.

Errors: reply `{"jsonrpc":"2.0","id":N,"error":{"message":"…"}}`. If the process exits, its tools return errors until the kernel restarts (no auto-restart in v1).
