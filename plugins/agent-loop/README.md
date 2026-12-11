# agent-loop
The server-side agent: wakes on a user message, asks the `llm` service, dispatches tool calls through the kernel, repeats (max 12 steps). It holds **no state of its own**: what the model sees is always `render(log)` (`render.js`), and each model call is logged as a `request` event (plus a `tools` event when the tool definitions change), so `rebuildRequest(log, seq)` returns exactly what was sent. Replay, forking and audit are free.

## Interfaces
| kind | name | details |
|---|---|---|
| requires (service) | `llm` | |
| provides (service) | `agent` | `wake(session, settings)` → `{done}` (409 error if running), `inject(session, payload, settings?)` → `{queued, position, duplicate?}` (queued until idle), `queued(session)`, `stop(session)`, `running(session)`, `settings(session, patch?)` → the full run settings a message would get, with `patch` on top (the scheduler runs jobs with `{tools: 'ask'}` / `{tools: 'off'}` this way) |
| routes | `POST /api/agent-loop/sessions/:id/message` | token. `{text, images:[dataURL \| {blob, mime}], meta?, settings, queue?, interrupt?}` → appends `user` event (settings and `meta`, provenance from UI plugins, ≤ 20 items / 16 KB, recorded on it; not rendered), 202 `{seq}`. While a run is active: 409, or with `queue:true` 202 `{queued, id, position}`; queued messages join the run after its current tool step (`steer: true` on the event) or start the next run (in memory only). `interrupt:true` queues it and stops the current step: the run ends, then all queued messages (oldest first) are logged and a new run starts (ui-web: Ctrl/Cmd+Enter, or ⚡ on a queued message) |
| | `POST /api/agent-loop/sessions/:id/wake` | token. `{settings?}`: run without a new message (after a fork / resume) |
| | `POST /api/agent-loop/sessions/:id/inject` | token. `{source, event?, run_id?, text?, data?, settings?}` → 202 `{queued, position, duplicate?}`: queues an `inject` event; logged and run when the session is idle (never between a tool call and its result); identical waiting events (source+event+run_id) are dropped |
| | `POST /api/agent-loop/sessions/:id/compact` | token. `{settings?, keep?}` → `{upto, kept, before, after, chunks?, merged?}` (before/after: estimated tokens) or `{skipped}`: write notes on the older part of the context now (ignores `summarize.enabled` and the triggers; keeps at most `keep` messages, default `summarize.keepMessages`, and `summarize.keepTokens`, counting the pinned request). `merged`: older notes were merged; `chunks`: the input was written as that many segments. When nothing is old enough but the notes are over `summarize.notesTokens`, it only merges. 409 while running |
| | `GET /api/agent-loop/sessions/:id/context` | rough size of what the model would see now (estimated tokens, characters / 3.5): `{system, tools, toolCount, summary, segments, pinned, history, total, messages, summarizedUpto, hidden, hiddenUpto, loaded?}` (`summary`: tokens of all notes; `segments`: how many; `pinned`: user messages shown again word for word) |
| | `GET /api/agent-loop/plugins` | plugins a session can switch and the defaults for new sessions: `{plugins: [{id, tools, context}], sessionPlugins: [ids] \| null}` |
| | `GET /api/agent-loop/sessions/:id/plugins` | plugins that add tools or system-prompt blocks, and whether each is on for this session: `{plugins: [{id, enabled, tools, context}], disabled}` |
| | `POST /api/agent-loop/sessions/:id/stop` | token. aborts the run (tools get an AbortSignal; the sandbox container is killed) |
| | `GET /api/agent-loop/sessions/:id/status` | `{running, queued: [{id, text, images}]}` |
| | `DELETE /api/agent-loop/sessions/:id/queue/:qid` | token. takes back a queued message → `{ok, text}`; 404 once it was logged |
| | `GET /api/agent-loop/sessions/:id/replay?seq=N` | dry replay: `{seq, sha256, request}`, the request logged at `seq` rebuilt from the log alone |
| | `POST /api/agent-loop/sessions/:id/replay` | token. `{seq, settings?, title?}` → 202 `{id, from}`: live replay. Forks just before the request at `seq` and runs the agent there, e.g. with another model |
| | `GET /api/agent-loop/diff?a=&b=` | branch diff: `{common, a, b}`, the last shared seq and each branch's events after it (`seq, kind, actor, summary`) |
| user events | `agent-loop.settings` | per-session override of the message settings (`provider, model, effort, temperature, tools, maxSteps, systemPrompt`), posted with `POST /api/sessions/:id/events`; the latest wins |
| user events | `agent-loop.plugins` | per-session plugin switches `{disabled: [plugin ids]}`; the latest wins. Context blocks and tools of those plugins are left out of the system prompt and tool definitions (a new `system`/`tools` event is logged on change); a call to one of their tools gets an error result through the dispatcher. A session that never ran uses the `sessionPlugins` setting (plugins on in new chats; unset = all); its first run pins that as an `agent-loop.plugins` event (actor `system`), so later changes to the setting leave it alone. Sessions that already ran without the event keep every plugin |
| context | – | **collects** fragments with `k.context.collect` and records the result as a `system` event whenever it changes |
| tools | – | lists `k.tools.list()` for the model; dispatches via `k.tools.dispatch` |
| events logged | `system`, `tools`, `request`, `user`, `assistant`, `meta` (title from first message), `tool_call`/`tool_result` (via dispatcher), `error`, `summary` and `llm_call` (rolling summaries), `agent-loop.mask` (hidden tool results), `agent-loop.tools` (dynamic tool definitions) | |
| tools registered | `read_result` (READ: show a hidden or truncated tool result, paged; offered whenever tools are on. Truncated results end with `…[truncated; N more characters. read_result {"call_id":…,"offset":…} shows the rest]`), `load_tools` (READ: load groups/tools; offered when `dynamicTools.enabled`) | |
| ephemeral emitted | `run` (`started`/`finished`), `delta`, `queue` (`{items}` after every queue change), `retry` (`{stream?, status?, code?, waitMs, retry, of, hinted}` while a model call waits to retry) | |
| lifecycle | `session.deleted`, `session.archived` | stops a running agent and drops its queues |
| settings (per message) | `provider, model, effort, temperature, tools: off\|ask\|auto, systemPrompt, maxSteps` | layers: plugin config < latest message < `agent-loop.settings` < this request; recorded on the `user` event; `approvals` reads `tools` |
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
| `maxStepsCap` | 50 | upper limit for `maxSteps` set per session or per request |
| `summarize` | `{enabled: false, triggerMessages: 60, triggerTokens: 100000, keepMessages: 20, keepTokens: 30000, segmentTokens: 1500, notesTokens: 12000, inputTokens: 80000, pinTokens: 20000, trigger: "estimate", prompt?}` | rolling summaries (compaction). Past `triggerMessages` rendered messages or `triggerTokens` (estimated, or with `trigger: "usage"` the provider's count for the last request plus an estimate for what came after; the count is used only when nothing that changes the request was logged since), the model writes notes on the events **since the previous summary** (a v2 `summary` event covering `from`..`upto`; earlier notes go in as reference only, so a detail is never a summary of a summary). The call is logged as `llm_call` (`purpose: "summary"`), sends tool rounds as plain text (no tool definitions needed) and asks for fixed sections: user instructions (quoted), decisions and why, facts (exact ids, paths, hashes), done, in progress / next step, open questions, hidden results still useful (`call_id`); `prompt` replaces the instruction (`{from}`, `{upto}`, `{tokens}`). The cut goes on a `user`/`inject` event or between tool rounds (never between a call and its result), keeping the most that fits `keepMessages` and `keepTokens`, or just the last round when even that is bigger. When the cut falls inside a request (a long tool loop), that request and the steers that joined it are shown again **word for word** after the notes (the `pin`, with its images) if they are at most `pinTokens`; a cut on a new request pins nothing. The model sees the notes as a user message that says they are its own summary, then the pinned messages, then the events after the cut. Input over `inputTokens` is written as several contiguous segments (`chunk: {i, n}`). When all notes together pass `notesTokens`, the oldest segments (all but the newest) are merged into one by the model (`merged: [seqs]`, `purpose: "summary-merge"`): the only place notes are written from notes. Logs with old (v1) summaries render as before |
| `hideToolResults` | `{enabled: true, triggerChars: 120000, keepChars: 40000}` | when visible tool output (results over 400 chars after the hide mark) passes `triggerChars`, an `agent-loop.mask {upto}` event hides older results: render shows `[hidden: result of name(args), N chars. read_result {"call_id":…} shows it]`. The newest `keepChars` (at least the newest call's) stay. The mark moves in batches, so requests between moves extend each other (prompt caching) |
| `dynamicTools` | `{enabled: false, unit: "group", core: [], groups: {}}` | only loaded tools get full definitions; every tool is listed by group with its first sentence in a tool index at the end of the system prompt (it changes only when the tool set does). The model calls `load_tools {groups|tools}`; with `unit: "group"` a tool loads its whole group (a group is the owning plugin). `core`: tool names or group ids always loaded; `groups`: `{id: description}` for the index. A call to a listed but unloaded tool loads it and runs. At each compaction, groups/tools not used since the previous one are dropped. The loaded set is an `agent-loop.tools` event and each change logs a new `tools` event, so `rebuildRequest` stays exact |
| `defaultProvider` / `defaultModel` | azure / provider default | when a client sends none (the web UI always sends them) |
| `defaultTools` | `off` | tools mode when a client sends none (headless clients) |
| `systemPrompt` | – | default system prompt when a client sends none |
