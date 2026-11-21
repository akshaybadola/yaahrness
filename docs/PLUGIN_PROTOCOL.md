# Out-of-process plugins (any language)

`plugin.json`: `{ "id": "my-plugin", "runtime": "process", "command": ["python3", "plugin.py"] }`. The kernel spawns the command with the plugin folder as
cwd and a **minimal environment** (`PATH`, `HOME`, `LANG`, `HARNESS_PLUGIN_ID` — no API keys). Protocol version **1**: UTF-8 JSON, one message per line on
stdin/stdout (JSON-RPC 2.0 shape: requests have `id`, notifications don't). stderr is shown in the kernel log. Anything non-JSON on stdout is ignored.
A working example: `examples/plugins/echo-py/plugin.py` (stdlib only).

## 1. Handshake (kernel → plugin)
```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocol":1,"id":"my-plugin","config":{},"dataDir":"/…/plugins/my-plugin","home":"/…/harness-data"}}
```
The plugin answers within 10 s with everything it contributes:
```json
{"jsonrpc":"2.0","id":1,"result":{
  "tools":[{"name":"py_echo","description":"…","parameters":{"type":"object","properties":{…}},"tier":"READ","timeoutMs":0}],
  "subscribe":["inject"],
  "context":[{"id":"my-plugin","text":"system-prompt fragment","requiresTools":true}],
  "userEvents":["my-plugin.decision"],
  "effectiveConfig":{"limit":10} }}
```
`effectiveConfig` (optional) is the config the plugin runs with after defaults; the configuration editor shows it. `userEvents` kinds (must be `<plugin id>.<name>`) may be appended by a UI with `POST /api/sessions/:id/events`; subscribe to them to react. Tools register in the same registry (same tiers, validation, policy and approval flow as Node plugins). `subscribe` kinds (or `"*"`) are delivered as notifications.
Process plugins cannot provide services, policies, HTTP routes or UI contributions in v1 (use a Node plugin for those).

## 2. Kernel → plugin
| method | kind | params | expected reply |
|---|---|---|---|
| `tool.call` | request | `{tool, args, session, call_id}` | `{content, isError?, data?, aborted?}` (same shape as a Node tool result) |
| `tool.cancel` | notification | `{call_id, session}` | none; stop the work and return from the pending `tool.call` |
| `event` | notification | `{event}` (a persisted event of a subscribed kind) | none |
| `shutdown` | notification | `{}` | exit (the kernel kills the process after 2 s) |

Handle requests concurrently (a tool may call back into the kernel while the kernel waits for its reply).

## 3. Plugin → kernel
| method | kind | params | result |
|---|---|---|---|
| `log.append` | request | `{session, kind, payload, actor?}` | the stored event |
| `log.read` / `log.readAll` / `log.latest` | request | `{session, since?, kinds?}` / `{session}` / `{session, kind}` | events / event / null |
| `session.list` / `session.create` | request | `{}` / `{title?}` | list / `{id}` |
| `events.emit` | request | `{session, type, data}` | null (ephemeral event) |
| `tools.list` / `tools.dispatch` | request | `{}` / `{session, call:{id,name,args}}` | tools / the logged `tool_result` payload |
| `llm.complete` | request | `{session, messages, purpose?, provider?, model?, effort?, temperature?}` (defaults from plugin config `llm`) | `{content, usage, seq}`. Needs `"permissions": ["llm"]` in plugin.json and an enabled `llm` provider. The kernel makes the call (keys never reach the plugin) and logs one `llm_call` event in `session`. Timeout: config `llm.timeoutMs`, default 300 s |
| `tool.progress` | notification | `{session, call_id, stream, text}` | none (shown live in the tool card) |
| `log` | notification | `{message}` | none (kernel log) |

Errors: reply `{"jsonrpc":"2.0","id":N,"error":{"message":"…"}}`. If the process exits, its tools return errors until the kernel restarts (no auto-restart in v1).
