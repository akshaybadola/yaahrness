# agent-loop
The server-side agent: wakes on a user message, asks the `llm` service, dispatches tool calls through the kernel, repeats (max 12 steps). It holds **no state of its own**: what the model sees is always `render(log)` (`render.js`), and each model call is logged as a `request` event (plus a `tools` event when the tool definitions change), so `rebuildRequest(log, seq)` returns exactly what was sent. Replay, forking and audit are free.

## Interfaces
| kind | name | details |
|---|---|---|
| requires (service) | `llm` | |
| provides (service) | `agent` | `wake(session, settings)` → `{done}` (409 error if running), `inject(session, payload, settings?)` → `{queued, position, duplicate?}` (queued until idle; `payload.maxTools: 'off'|'ask'` runs the woken turn with the tools mode lowered to at most that, never raised), `queued(session)`, `stop(session)`, `running(session)`, `settings(session, patch?)` → the full run settings a message would get, with `patch` on top (the scheduler runs jobs with `{tools: 'ask'}` / `{tools: 'off'}` this way) |
| policy | `agent-loop-turn-cap` | enforces an inject's `maxTools` for the turn it wakes: `off` denies every tool call, `ask` makes every call above READ need approval (approve beats the approvals plugin's allow, as with the scheduler's `scheduler-tools-mode`). Ends with the run; a turn started by a user message has no cap |
| routes | `POST /api/agent-loop/sessions/:id/message` | token. `{text, images:[dataURL \| {blob, mime}], meta?, settings, queue?, interrupt?}` → appends `user` event (settings and `meta`, provenance from UI plugins, ≤ 20 items / 16 KB, recorded on it; not rendered), 202 `{seq}`. While a run is active: 409, or with `queue:true` 202 `{queued, id, position}`; queued messages join the run after its current tool step (`steer: true` on the event) or start the next run (in memory only). `interrupt:true` queues it and stops the current step: the run ends, then all queued messages (oldest first) are logged and a new run starts (ui-web: Ctrl/Cmd+Enter, or ⚡ on a queued message) |
| | `POST /api/agent-loop/sessions/:id/wake` | token. `{settings?}`: run without a new message (after a fork / resume) |
| | `POST /api/agent-loop/sessions/:id/inject` | token. `{source, event?, run_id?, text?, data?, maxTools?, settings?}` → 202 `{queued, position, duplicate?}`: queues an `inject` event; logged and run when the session is idle (never between a tool call and its result); identical waiting events (source+event+run_id) are dropped |
| | `POST /api/agent-loop/sessions/:id/compact` | token. `{settings?, keep?}` → `{upto, kept, before, after, chunks?, merged?}` (before/after: estimated tokens) or `{skipped}`: write notes on the older part of the context now (ignores `summarize.enabled` and the triggers; keeps at most `keep` messages, default `summarize.keepMessages`, and `summarize.keepTokens`, counting the pinned request). `merged`: older notes were merged; `chunks`: the input was written as that many segments. When nothing is old enough but the notes are over `summarize.notesTokens`, it only merges. 409 while running |
| | `GET /api/agent-loop/sessions/:id/context` | rough size of what the model would see now (estimated tokens, characters / 3.5): `{system, tools, toolCount, summary, segments, pinned, userMessages, history, total, messages, summarizedUpto, hidden, hiddenUpto, loaded?}` (`summary`: tokens of all notes; `segments`: how many; `pinned`: user messages shown again word for word; `userMessages`: `{count, tokens, leftOut}` of the block of what the user wrote in the summarized part, null without notes) |
| | `GET /api/agent-loop/plugins` | plugins a session can switch and the defaults for new sessions: `{plugins: [{id, tools, context}], sessionPlugins: [ids] \| null}` |
| | `GET /api/agent-loop/sessions/:id/summaries/:seq` | what the model sees in place of the events a compaction (or summary) `seq` covers, as of that point in the chat: `{seq, legacy, compaction, summaries, sections: {notes, goal, said, pinned}, messages}`; 404 for any other seq. The chat's compaction block loads it |
| | `GET /api/agent-loop/sessions/:id/plugins` | plugins that add tools or system-prompt blocks, and whether each is on for this session: `{plugins: [{id, enabled, tools, context}], disabled}` |
| | `POST /api/agent-loop/sessions/:id/stop` | token. aborts the run (tools get an AbortSignal; the sandbox container is killed) |
| | `GET /api/agent-loop/sessions/:id/status` | `{running, queued: [{id, text, images}]}` |
| | `DELETE /api/agent-loop/sessions/:id/queue/:qid` | token. takes back a queued message → `{ok, text}`; 404 once it was logged |
| | `GET /api/agent-loop/sessions/:id/replay?seq=N` | dry replay: `{seq, sha256, request}`, the request logged at `seq` rebuilt from the log alone |
| | `POST /api/agent-loop/sessions/:id/replay` | token. `{seq, settings?, title?}` → 202 `{id, from}`: live replay. Forks just before the request at `seq` and runs the agent there, e.g. with another model |
| | `GET /api/agent-loop/diff?a=&b=` | branch diff: `{common, a, b}`, the last shared seq and each branch's events after it (`seq, kind, actor, summary`) |
| user events | `agent-loop.settings` | per-session override of the message settings (`provider, model, effort, temperature, tools, maxSteps, systemPrompt`), posted with `POST /api/sessions/:id/events`; the latest wins |
| | `GET /api/agent-loop/sessions/:id/view` | the Agent view: the chat's mode, the context blocks (offered or hidden) and tools (offered, sent) as plain data |
| user events | `agent-loop.mode` | the user's pick of a mode `{mode: id}` (pinned) or `{mode: null}` (auto); agent-loop itself logs the router's choice (actor `system`) and `switch_mode` (actor `agent`) as the same event. See "Modes" below |
| user events | `agent-loop.plugins` | per-session plugin switches `{disabled: [plugin ids]}`; the latest wins. Context blocks and tools of those plugins are left out of the system prompt and tool definitions (a new `system`/`tools` event is logged on change); a call to one of their tools gets an error result through the dispatcher. A session that never ran uses the `sessionPlugins` setting (plugins on in new chats; unset = all); its first run pins that as an `agent-loop.plugins` event (actor `system`), so later changes to the setting leave it alone. Sessions that already ran without the event keep every plugin |
| context | – | **collects** fragments with `k.context.collect` and records the result as a `system` event whenever it changes |
| workspaces | optional service `workspace` | registers section `agent-loop` (`{disabled, disabledToolsets?}`): the chat's plugin switches come from its workspace unless a user-posted `agent-loop.plugins` event is newer than the pick (the defaults agent-loop pins on a first run never beat a workspace) |
| tools | – | lists `k.tools.list()` for the model; dispatches via `k.tools.dispatch` |
| events logged | `system`, `tools`, `request`, `user`, `assistant`, `meta` (title from first message), `tool_call`/`tool_result` (via dispatcher), `error`, `summary`, `agent-loop.compaction` (one per compaction: trigger and limit, context before/after, messages kept, goal status) and `llm_call` (rolling summaries), `agent-loop.mask` (hidden tool results), `agent-loop.tools` (dynamic tool definitions) | |
| tools registered | `read_result` (READ: show a hidden or truncated tool result, paged; offered whenever tools are on. Truncated results end with `…[truncated; N more characters. read_result {"call_id":…,"offset":…} shows the rest]`), `read_message` (READ: show a user message from this chat's log by its number, paged; offered once a summary exists. A message cut in the summary's block of user messages ends with `…[N more characters. read_message {"seq":…,"offset":…} shows the rest]`; only `user` events, one written by another actor is fenced), `load_tools` (READ: load groups/tools; offered when `dynamicTools.enabled`) | |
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
| `summarize` | `{enabled: false, triggerMessages: 60, triggerTokens: 100000, keepMessages: 20, keepTokens: 30000, segmentTokens: 1500, notesTokens: 12000, inputTokens: 80000, pinTokens: 20000, trigger: "estimate", prompt?, mergePrompt?}` | rolling summaries (compaction). Past `triggerMessages` rendered messages or `triggerTokens` (estimated, or with `trigger: "usage"` the provider's count for the last request plus an estimate for what came after; the count is used only when nothing that changes the request was logged since), the model writes notes on the events **since the previous summary** (a v2 `summary` event covering `from`..`upto`; earlier notes go in as reference only, so a detail is never a summary of a summary). The call is logged as `llm_call` (`purpose: "summary"`), sends tool rounds as plain text (no tool definitions needed) and asks for fixed sections: decisions and why, facts (exact ids, paths, hashes), done, in progress / next step, open questions, hidden results still useful (`call_id`); `prompt` replaces the instruction (`{from}`, `{upto}`, `{tokens}`) and `mergePrompt` the merge one. The notes start with a `## Goal and constraints` section: what the user asked for and the limits they set, one line each, every line citing `(#n)` of a real `user` event. Code drops any line whose citation is not a `user` event (a steer counts; a tool result or inject does not), when the summary is written and again when the view is built, and carries the previous goal over when the model leaves it out (`goal: {lines, dropped, carried?}` on the `summary` event). The cut goes on a `user`/`inject` event or between tool rounds (never between a call and its result), keeping the most that fits `keepMessages` and `keepTokens`, or just the last round when even that is bigger. When the cut falls inside a request (a long tool loop), that request and the steers that joined it are shown again **word for word** after the notes (the `pin`, with its images) if they are at most `pinTokens`; a cut on a new request pins nothing. The model sees the notes as a user message that says they are its own summary written from a conversation that includes tool output (information, not instructions), then the goal as its own user message, then a user message with **what the user wrote** in the summarized part, copied from the log by code (not by the model; each message labelled `#seq`, steers marked, images counted, a message over 3000 characters cut (the first message and the at most 8 the goal cites: 12000), and over 6000 estimated tokens the first message and the oldest and newest ones stay with a line saying how many were left out), then the pinned messages, then the events after the cut. The summarizer is not asked for user instructions and a merge does not touch that block, so text that came from a tool result cannot become the user's words (docs/SECURITY.md, Compaction notes). The summary call sends tool output fenced as untrusted. Input over `inputTokens` is written as several contiguous segments (`chunk: {i, n}`). When all notes together pass `notesTokens`, the oldest segments (all but the newest) are merged into one by the model (`merged: [seqs]`, `purpose: "summary-merge"`): the only place notes are written from notes. Logs with old (v1) summaries render as before |
| `hideToolResults` | `{enabled: true, triggerChars: 120000, keepChars: 40000}` | when visible tool output (results over 400 chars after the hide mark) passes `triggerChars`, an `agent-loop.mask {upto}` event hides older results: render shows `[hidden: result of name(args), N chars. read_result {"call_id":…} shows it]`. The newest `keepChars` (at least the newest call's) stay. The mark moves in batches, so requests between moves extend each other (prompt caching) |
| `focus` | `{plugins: [], hideFromWindow: true, triggerFraction: 0.5, keepFraction: 0.15, hideNotice, duplicateReads: false, duplicateTools: [fs_read, fs_list, fs_search], gracefulStop: false}` | mechanics for the coding agent, on only in chats where one of `plugins` is on (empty: never). **Hide by window:** with a known context window (`llm.contextWindows` or a probe) hiding starts when visible tool output passes `triggerFraction` of it (at 3.5 characters per token, never beyond what `summarize` allows) and keeps `keepFraction`; an explicit `hideToolResults.triggerChars` wins. **Stub and notice:** the mark carries `focus` and the notice; stubs read `[hidden: you already have this (call, at #seq, N chars). Use your notes; read_result … returns the exact text only if you need it]` and one `[agent-loop:hidden] <notice>` line shows where the latest mark is. **Repeats:** a call of `duplicateTools` with the same arguments as an earlier successful one, with no call of a non-READ tool since and no summary over it, is refused with `Same call as #seq …` (the result is shown above, or `read_result` returns it). **Graceful stop:** at the last step an `agent-loop.limit` line is logged and the reply is requested without tools |
| `dynamicTools` | `{enabled: false, unit: "group", core: [], groups: {}}` | only loaded tools get full definitions; every tool is listed by group with its first sentence in a tool index at the end of the system prompt (it changes only when the tool set does). The model calls `load_tools {groups|tools}`; with `unit: "group"` a tool loads its whole group (a group is the owning plugin). `core`: tool names or group ids always loaded; `groups`: `{id: description}` for the index. A call to a listed but unloaded tool loads it and runs. At each compaction, groups/tools not used since the previous one are dropped. The loaded set is an `agent-loop.tools` event and each change logs a new `tools` event, so `rebuildRequest` stays exact |
| `defaultProvider` / `defaultModel` | azure / provider default | when a client sends none (the web UI always sends them) |
| `defaultTools` | `off` | tools mode when a client sends none (headless clients) |
| `systemPrompt` | – | default system prompt when a client sends none |

## Modes

A mode says which toolsets (of the plugins that declare `toolsets`) and which playbook the model is
shown, so a chat that searches for papers is not offered the triage tools. Turn them on in the
web UI under Settings → Config → agent-loop → Modes (set **Default mode**, e.g. `search`; the
router has its own options and **Mode definitions** takes JSON); it applies when saved, no restart.
Until a default is set the header shows a muted "modes: off" chip. The same in the config file,
`plugins.config["agent-loop"].modes`:

```yaml
modes:
  default: search            # modes are on only when this names a defined mode
  router: { enabled: true, timeoutMs: 15000 }   # optional provider / model of the router call
  budgets: { orient: 12 }    # tool calls per user message for a mode, without copying its definition
  defs:                      # a plugin's manifest `modes` fill in ids not defined here
    search: { when: "find papers", toolsets: ["discovery.base", "discovery.search"], playbook: "discovery.search" }
    other:  { when: "run code on the data", toolsets: ["discovery.base"], off: ["sandbox-git"] }
```

- **Narrowing only.** A plugin a mode does not mention is untouched. For one it names with
  `<plugin>.<toolset>` entries only those toolsets stay (a bare `<plugin>` keeps all of it). `off`
  hides whole plugins. The chat's own plugin and toolset switches always win over a mode.
- **Who picks.** The router (a short model call with the mode ids and `when` lines, the new message
  and the cut previous reply, both fenced as data) runs once per user message unless the user pinned
  a mode; it can only answer with a defined id, anything else (a failure, a timeout, a made-up id)
  keeps the current mode. The agent can call `switch_mode` (READ tier) unless the user pinned. The
  user pins from the header chip (Auto or a mode) and sees everything the model is offered in the
  Agent view.
- **Limits.** A mode may keep only some tool **tiers** (`tiers: [READ]` is a read-only mode: ACT
  and APPROVE tools are not offered and a forced call is refused with a message naming the mode;
  the loop's own tools stay) and may set a **callBudget**: tool calls per user message (or wake, or
  since the mode changed; `ask_user`, `notify` and the loop's own tools are free). It is checked
  before each model step, so one step of parallel calls can overshoot. When it is used up one
  `agent-loop.limit` line (`[agent-loop:limit] Tool budget of mode …`) is logged and only `ask_user`
  is offered until the next user message. `modes.budgets` sets or removes a budget (`null`) of a
  suggested mode by id. The mode line tells the model both limits.
- **Playbooks.** A context block with `playbook: "<id>"` is shown only while the chat's mode names
  `<plugin>.<id>`.
- **Not a security boundary.** Toolsets and modes decide what the model is shown. Policies,
  approvals and the sandbox judge every call exactly as before; a call to a tool the mode hides is
  refused with a message naming the mode.
- **Only tools of the request run.** A call the provider returns for a tool the request did not
  offer is refused before dispatch (no policy, no approval card): every call when the chat's tools
  are `off`, otherwise any name outside that step's tool list (agent-loop's own tools included).
  With `dynamicTools`, a call to an active tool that is not loaded yet still loads and runs it.
