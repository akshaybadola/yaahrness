# agent-loop
The server-side agent: wakes on a user message, asks the `llm` service, dispatches tool calls through the kernel, repeats (max 12 steps). It holds **no state of its own**: what the model sees is always `render(log)` (`render.js`), and each model call is logged as a `request` event (plus a `tools` event when the tool definitions change), so `rebuildRequest(log, seq)` returns exactly what was sent. Replay, forking and audit are free.

## Interfaces
| kind | name | details |
|---|---|---|
| requires (service) | `llm` | |
| provides (service) | `agent` | `wake(session, settings)` → `{done}` (409 error if running), `inject(session, payload, settings?)` → `{queued, position, duplicate?}` (queued until idle), `queued(session)`, `stop(session)`, `running(session)` |
| routes | `POST /api/agent-loop/sessions/:id/message` | token. `{text, images:[dataURL], settings}` → appends `user` event (settings recorded on it), 202; 409 if running |
| | `POST /api/agent-loop/sessions/:id/wake` | token. `{settings?}`: run without a new message (after a fork / resume) |
| | `POST /api/agent-loop/sessions/:id/inject` | token. `{source, event?, run_id?, text?, data?, settings?}` → 202 `{queued, position, duplicate?}`: queues an `inject` event; logged and run when the session is idle (never between a tool call and its result); identical waiting events (source+event+run_id) are dropped |
| | `POST /api/agent-loop/sessions/:id/stop` | token. aborts the run (tools get an AbortSignal; the sandbox container is killed) |
| | `GET /api/agent-loop/sessions/:id/status` | `{running}` |
| context | – | **collects** fragments with `k.context.collect` and records the result as a `system` event whenever it changes |
| tools | – | lists `k.tools.list()` for the model; dispatches via `k.tools.dispatch` |
| events logged | `system`, `user`, `assistant`, `meta` (title from first message), `tool_call`/`tool_result` (via dispatcher), `error` | |
| ephemeral emitted | `run` (`started`/`finished`), `delta` | |
| lifecycle | `session.deleted` | stops a running agent |
| settings (per message) | `provider, model, effort, temperature, tools: off\|ask\|auto, systemPrompt` | recorded on the `user` event; `approvals` reads `tools` |
| files | – | |

## Example
```
POST /api/agent-loop/sessions/<id>/message   {"text":"list the files","settings":{"tools":"auto"}}   -> 202
POST /api/agent-loop/sessions/<id>/stop      {}                                                      -> cancels the run
```
```js
const { done } = k.services.get("agent").wake(sessionId, { provider: "azure", tools: "ask" })
await done
```

## Settings
| key | default | |
|---|---|---|
| `maxSteps` | 12 | tool steps per run |
| `defaultProvider` / `defaultModel` | azure / provider default | when a client sends none (the web UI always sends them) |
| `defaultTools` | `off` | tools mode when a client sends none (headless clients) |
| `systemPrompt` | – | default system prompt when a client sends none |
