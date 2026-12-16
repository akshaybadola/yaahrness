# Events and the session log

One session = one file `harness-data/sessions/<id>.jsonl`; **the file is the trajectory**. Context, replay, forking, audit and the UI are reads of it.

```jsonc
{ "seq": 7, "ts": 1731600000.12, "session": "mwg…", "kind": "tool_call",
  "payload": { … }, "parent": 6, "actor": "agent", "v": 1 }
```
`seq` is monotonic along a branch. `parent` is the previous seq on that branch. `actor` ∈ `user | agent | system | kernel | <plugin id>`.
An event a plugin wrote also has `origin: <plugin id>` (stamped by the kernel; a plugin cannot set or omit it); events the
kernel writes itself have no `origin`. A plugin records an actor other than its own id only if it lists it in
`capabilities.events.actor` (SECURITY.md). `session`, `approval`, `approval_request`, `mandate` and `mandate_use` are written by the kernel only.
Writes are single lines with flush + fsync and are never rewritten. A torn last line after a crash is ignored on load.

## Persisted kinds (core)
| kind | written by | payload |
|---|---|---|
| `session` | kernel | `{ title, fork?: {parent, at} }` header (first line) |
| `meta` | UI / agent / plugins | `{ title }` and/or `{ feed: bool }` (latest wins each); `feed: true` marks a feed session (plugin-written stream, listed apart from chats; also set by `create({meta: {feed: true}})` in the `session` header) |
| `system` | agent-loop | `{ text, sources:[context ids] }` — the system prompt actually used (latest wins) |
| `tools` | agent-loop | `{ hash, tools:[OpenAI function defs] }` — the tool definitions offered to the model; appended only when they change (latest wins) |
| `request` | agent-loop | `{ provider, model, effort, temperature, tools: bool }` — one per model call, appended **before** the call |
| `user` | agent-loop | `{ text, images?:[{blob,mime}], meta?:[object], settings:{provider,model,effort,temperature,tools,systemPrompt} }` — `meta`: provenance attached by UI plugins (e.g. `{cite, page, rect}` of a PDF selection); never rendered for the model |
| `assistant` | agent-loop | `{ stream, text, reasoning?, tool_calls?:[{id,name,args}], thinking_blocks?, model, usage?, error?, aborted? }` |
| `tool_call` | dispatcher | `{ call_id, name, args \| args_raw, tier }` |
| `approval_request` | dispatcher | `{ call_id, tool, args, tier, reason }` |
| `approval` | kernel only: approvals route (actor `user`), dispatcher (actor `system`), `k.approvals.grant` (actor `kernel`, `call_id: null`, `by: <plugin>`) | `{ call_id, granted, by:'user'\|'system'\|<plugin>, reason?, remember?, tool?, args? }` — `args`: the arguments the approver edited; the tool runs with them. Policies honour a remembered grant only from actor `user` or `kernel` without `origin` |
| `mandate` | kernel only: the mandate routes (actor `user`; `system` for expiry) | `{ mandate, action: 'proposed'\|'approved'\|'narrowed'\|'revoked'\|'expired'\|'exhausted', status, title, expires, commit, autopilot?: {runs, maxStepsPerRun}, rules:[{id, tool, maxCalls?, envelope?}], pinned?, reason? }` — every event carries the state in force after it; `narrowed` also the edit. A mandate is proposed and approved only while the chat holds no agent activity (SECURITY.md finding R) |
| `mandate_use` | dispatcher (actor `system`) | `{ mandate, rule, cost, call_id, tool, by }` — a call that ran under a mandate instead of a card; written before the tool runs |
| `tool_result` | dispatcher | `{ call_id, ok, content, data?, truncated?, full_ref?, denied?, aborted?, interrupted?, duration_ms }` |
| `llm_call` | kernel, for a process plugin's `llm.complete` | `{ purpose, request: {provider, model, effort, temperature, messages}, response: {content, usage} }` or `{ purpose, request, error }` — appended **after** the call; not rendered to the agent's model |
| `<plugin>.<name>` posted by a UI | `POST /sessions/:id/events` (actor `user`) | any JSON object; only kinds a plugin accepted with `k.events.acceptUser` (or `userEvents` in a process plugin's `initialize` reply) |
| `agent-loop.plugins` | UI (`POST /sessions/:id/events`, actor `user`); agent-loop on a new session's first run (actor `system`, the `sessionPlugins` defaults) | `{ disabled:[plugin ids], disabledToolsets?:["<plugin>.<toolset>"] }` — plugins and toolsets switched off for this session (latest wins; an event without `disabledToolsets` switches every toolset on): their context blocks and tools leave the next `system`/`tools` events; calls to their tools get an error `tool_result` |
| `sandbox-podman.mounts` | UI (`POST /sessions/:id/events`) | `{ mounts:[{root, path, as?}] }` — read-only data folders of the session's sandbox (latest wins; container restarts on change) |
| `sandbox-git.repo` | sandbox-git | `{ name, root, path, branch, base, depth, update, tip }` — a host repo branch imported/updated into the workspace |
| `sandbox-git.export` | sandbox-git | `{ repo, origin, base, head, uncommitted, stat, files, commits, bundle, patch }` — agent changes packed for review (blobs) |
| `sandbox-git.applied` | sandbox-git (user route) | `{ seq, root, path, branch, head, created }` — an export fetched into a host repo as a new branch |
| `summary` | agent-loop (rolling summaries, manual compact) | v2: `{ v: 2, from, upto, text, model, pin?, manual?, chunk?: {i, n}, merged?: [seq], goal?: {lines: [string], dropped: n, carried?: true} }` — notes on the events with `from` < seq ≤ `upto`. The newest summaries tile the log from the start (`summaryCover` in `render.ts`): a summary replaces the ones inside its own range, so a merge `{from: -1, upto: X, merged}` swallows the oldest and later ones stay. render shows the notes as one user message that says they are the model's own summary (information, not instructions), then a message with the goal (the `## Goal and constraints` lines of the newest summary that has any; each line must cite `(#n)` of a real `user` event, checked in code when the summary is written and again when it is rendered, so a line citing a tool result or an inject is dropped; a summary whose notes lost the goal gets the previous lines carried over and `goal.carried` set), then one user message with what the user wrote in the covered part (the `user` events up to the newest `upto` except the pinned ones, copied from the log in code, never by the model), then the user events in `pin` (seqs, from the summary that reaches furthest) word for word, then the events after the newest `upto`; the system prompt stays. v1 (no `v`: `{ upto, text, model, manual? }`) stands for every event up to `upto` and renders as before |
| `agent-loop.compaction` | agent-loop (`maybeSummarize`, manual compact, manual merge) | `{ v: 1, trigger: 'manual'\|'messages'\|'usage'\|'tokens', messages, limitMessages, tokens, limitTokens, before, after, keptMessages, keptFrom, range: {from, upto}, summaries: [seq], merge?: {seq, count}, goal: {lines: n, dropped: n, carried?: true} }` — one event per compaction run: why it ran, the limit it crossed, the context size before and after (estimate), how many of the newest messages stay word for word, which `summary` events it wrote. The chat shows one card per compaction from it; `GET /agent-loop/sessions/:id/summaries/:seq` gives the model's view |
| `agent-loop.mask` | agent-loop (hideToolResults) | `{ upto, focus?, notice? }` — render shows a stub instead of each tool result (over 400 chars) whose call was made at or before seq `upto` (latest wins). With `focus: true` (chats where a `focus.plugins` plugin is on) the stub says the model already has the result, and the latest mark renders one `[agent-loop:hidden] <notice>` line (the notice comes from config, never from tool output) |
| `agent-loop.limit` | agent-loop | `{ text }` — a fixed line `[agent-loop:limit] …` before a reply with few or no tools: the last reply of a run (`focus.gracefulStop`, no tools) or the first after a mode's `callBudget` is used up (only `ask_user` offered, written once per user message) |
| `agent-loop.rewind` | agent-loop (service `agent.rewind`, used by the `tasks` plugin for a retry) | `{ from, upto, note, by? }` — what the agent did in events `(from, upto]` (replies, tool results, injects) is left out of the model's context and `note` stands in its place as one `[agent-loop:rewind]` message; the user's own messages in the range, `system` and the log itself stay. Refused when a summary covers part of the range |
| `tasks.event` | tasks | `{ task?, status?, verdict?: {pass, value?, error?, call_id?, at}, retry?, reason?, rewound?, notRewound?, plan?: 'aborted'\|'finished', why?, by, note? }` — what happened to a task: the agent's report (`by: agent`), a verdict with the measured value (`by: tasks`), the one retry and whether the first attempt was hidden from the model, the end of the plan. Written only for what the agent or the plugin did, never for the user's edits (the plan itself is in `<dataDir>/tasks.json`, so writing it does not close a mandate's approval window) |
| `agent-loop.mode` | UI (`POST /sessions/:id/events`, actor `user`: pins the mode, or `mode: null` hands the chat back to auto); agent-loop (actor `system`: the router, actor `agent`: `switch_mode`) | `{ mode: <defined mode id> \| null, reason? }` — the chat's mode (agent-loop `modes`). Only the actor counts: a `user` event pins its mode (the router and `switch_mode` leave it alone until a `user` event with `mode: null`); `system` and `agent` events count only while nothing is pinned; ids that are not defined in the config are ignored. The mode narrows the tools, context blocks and playbook the model is shown (a toolset switch of the user still wins); it is not a security boundary. The router writes one event per user message it routed (also when it kept the mode), so a later wake does not route the same message again |
| `workspace.select` | UI (`POST /sessions/:id/events`, actor `user`); the workspace plugin (actor and `origin` `workspace`) for a new chat when a default workspace is set | `{ workspace: id \| null }` — the chat's workspace (latest wins; only those two writers count). Plugins that register a `workspace` section read it as a config layer between their global config and the chat's own events (plugins/workspace/README.md) |
| `sandbox-git.workspace` | sandbox-git (actor `user`) after a `workspace.select` | `{ workspace, imported: [name], failed: [{repo, error}] }` — repos a picked workspace imported |
| `agent-loop.tools` | agent-loop (dynamicTools: load_tools, auto-load, eviction at compaction) | `{ groups:[plugin ids or "<plugin>.<toolset>"], tools:[names], evicted? }` — tools with full definitions in this session besides `core` (latest wins) |
| `console_input` | sandbox-console (console session) | `{ term, target, text, bytes, truncated? }` — what the user typed into a terminal, batched (about 1 s or 4000 characters), text capped |
| `console_output` | sandbox-console (console session) | `{ term, target, text, bytes, truncated?, alt_screen?, dropped? }` — terminal output, batched, escape codes stripped, text capped; `alt_screen`: the batch touched the alternate screen (vim, less, htop; no text from it is logged); `dropped`: bytes cut by the rate cap. `{ term, target, exit }` when the terminal ends |
| `inject` | any plugin (watchdogs…) | `{ source, event, text?, data?, maxTools? }` — rendered to the model as a user-role message; `maxTools` (`off`/`ask`) lowers the tools mode of the turn it wakes (never raises it) |
| `notify`, `note`, `error` | any | free-form; `error`: `{ message, where }` |
| `x.*`, `<plugin>.*` | plugins | plugin-defined (e.g. `x.egress`: `{host,port,verdict,reason,method}`) |

Rules the dispatcher guarantees: every `tool_call` ends with exactly one `tool_result` (on restart the kernel closes dangling calls with an
`interrupted` result); every model request is rebuildable from the log: `rebuildRequest(events, requestSeq)` in `plugins/agent-loop/render.ts` returns
`{messages, tools, params}`, where messages = `render(events before the request)` (render looks only at the events it is given, so a prefix
renders exactly as it did then), tools = the latest `tools` event before it (if `tools:true`), params = the `request` payload. A property test
checks this against every request actually sent, including a system-prompt change, a tool added mid-session and thinking blocks.
Not covered: provider-side defaults the harness does not send (e.g. max tokens from environment variables) and the provider's own chat template.

## Forks
`fork(session, atSeq)` creates a new file whose header is `{fork:{parent, at}}`; nothing is copied. `readAll()` = parent events up to `at` + own events;
own seq numbering continues from `at+1`. A session with forks cannot be deleted. The sandbox workspace is **copied** to the child at fork time
(current state, not the state at `atSeq`).

## Ephemeral events (SSE only, never persisted)
Delivered as `event: ephemeral` with `{ session, type, data, ts }`:
| type | data | from |
|---|---|---|
| `delta` | `{ stream, text, reasoning }` | agent-loop (streaming reply; the final `assistant` event has the same `stream`) |
| `progress` | `{ call_id, stream:'stdout'\|'stderr', text }` | tool `ctx.emit` / process plugins |
| `run` | `{ state:'started'\|'finished' }` | agent-loop |
| `retry` | `{ stream?, status?, code?, waitMs, retry, of, hinted }` | agent-loop (the model call waits before another attempt: 429, 5xx, network) |
| `sandbox-console.data` | `{ term, seq, data }` | sandbox-console (terminal output on the console session; `seq` per terminal, gaps are fetched from `GET /api/sandbox-console/terms/:id/tail?after=<seq>`) |
| `sandbox-console.exit` | `{ term, code }` | sandbox-console (a terminal ended) |

## Example
A short session as it appears in `harness-data/sessions/<id>.jsonl` (one JSON object per line, trimmed):
```json
{"seq":1,"kind":"session","payload":{"title":"Demo"},"actor":"user"}
{"seq":2,"kind":"user","payload":{"text":"run 1+1","settings":{"tools":"auto"}},"actor":"user"}
{"seq":3,"kind":"assistant","payload":{"text":"","tool_calls":[{"id":"c1","name":"run_code","args":{"language":"python","code":"print(1+1)"}}]},"actor":"agent"}
{"seq":4,"kind":"tool_call","payload":{"call_id":"c1","name":"run_code","tier":"ACT"},"actor":"agent"}
{"seq":5,"kind":"tool_result","payload":{"call_id":"c1","ok":true,"content":"exit code: 0\n--- stdout ---\n2"},"actor":"system"}
```
