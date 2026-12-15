# UI contract

The web UI (`plugins/ui-web`) is a plugin like any other: it talks to the kernel only through the HTTP API in KERNEL_HTTP_API.md.
Any other UI (CLI, mobile, Slack bot…) can replace it by implementing the same calls.

## What a UI needs
1. Sign in: a browser follows the one-time login link the server prints (`/api/login?code=…`) and gets an HttpOnly cookie; other clients send `x-harness-token` (from `<home>/api-token`). `GET /hello` → `{authenticated, plugins, tools, …}` (no token, ever). `GET /sessions` → list. With the cookie, every request that is not GET/HEAD sends `x-harness-request: 1`.
2. Open a session: `GET /sessions/:id/events`, then `GET /sessions/:id/stream?since=<lastSeq>` (SSE). Fold events into messages (`ui-web/web/src/events.ts` is the reference fold).
3. Send: `POST /agent-loop/sessions/:id/message`. Stop: `…/stop`. Approve/deny (optionally with edited `args`): `POST /approvals/:callId`. Compact: `…/compact`; context breakdown: `GET …/context`. A compaction is shown as a block like a tool call, from its `agent-loop.compaction` event (a `summary` event with no compaction event, from an older chat, gets a block too): why it ran, the range, how many newest messages stay word for word, the context size before and after, the goal status; opening it loads `GET …/summaries/:seq` and shows the goal, the notes, what the user wrote and the pinned messages in full, never cut. Text is shown as text (the notes are model output).
4. Settings (provider, model, effort, tool mode) are UI state; they are sent with each message and recorded on the `user` event.

## Extension points: plugins draw their own UI
A plugin serves browser modules from a directory and declares contributions:
```js
k.assets('ui')            // serves <plugin>/ui/* (and one subdirectory level) at /api/assets/<id>/
k.contribute('ui.renderer', { kind: 'x.egress', module: 'egress-event.js' })
```
Modules are plain ES modules (no framework, no build step). The UI loads every contribution at start
(`GET /contributions`) and `import()`s the modules. Browser modules run with the app's origin and share its sign-in cookie (`api.fetch` adds `x-harness-request`), so a module can call any token route of any plugin and of the kernel, whatever runtime its plugin's backend uses (SECURITY.md, "UI token"): only ship code you trust.

| point | data | where it shows | module ctx |
|---|---|---|---|
| `ui.renderer` | `{kind, module, also?, merge?}` | one chat block per event of `kind`. Kinds in `also` attach to an existing block whose module `foldKey(event)` returns the same key (e.g. `notify.answer` onto its `notify.question`). `merge: true`: a later event of the same `kind` with the same `foldKey` joins the existing block instead of adding one: `ctx.event` is the newest, `ctx.related` all of them in order (plus `also` kinds), and the block moves to the newest position (a status card updated in place, a run's metrics in one card). Events whose `foldKey` is `undefined` stay separate blocks. A renderer for `notify` replaces the built-in banner (the notify plugin ships one) | `{event, related, session, api}` |
| (header) | – | ui-web's header shows the chat's mode as a chip when agent-loop `modes` is on (while it is off but plugins suggest modes, a muted "modes: off" chip says how to turn them on) (menu: Auto or pin a mode, posts `agent-loop.mode`) and a `view` button that opens the Agent view (GET `/api/agent-loop/sessions/:id/view`). Both draw server text as plain text only; a mode change is a one-line note in the chat. | – |
| `ui.panel` | `{id, title, icon?, order?, module}` | a tab in the side pane. Every registered panel has a tab (sorted by `order`, then registration), except in a chat where its plugin is switched off (Plugins in the sidebar, `agent-loop.plugins`): then its tab and its `ui.toolbar` buttons are hidden and `openPanel` refuses with a notice. Renderers and tool cards stay, so earlier events still display. Mounted the first time its tab is shown, then kept mounted (also while the pane is collapsed); remounted per chat. **Must handle `props = {}`** (nothing opened yet). Props must be JSON. | `{session, props, api}` |
| `ui.toolcard` | `{tools: [name], module}` | inside the tool cards of those tools. Plugin events with `payload.call_id` of that call arrive in `related` (e.g. `sandbox-files.change`) | `{call, related, session, api}` |
| `ui.toolbar` | `{id, title, label?, icon?, panel?, module?}` | a button in the composer bar showing `icon` + `label` (default `title`; the text always shows, since emoji need an emoji font): opens `panel`, or calls the module's `run(ctx)` | `{api}` |
| `ui.command` | `{name, aliases?, args?, help?, usage?, requiresArgs?, module}` | a `/name` command in the composer, listed by `/help` and completed in the `/` popup. Built-in names win a clash; the plugin's command stays reachable as `/plugin:name`. Not run while its plugin is off in the chat | module exports `run({argv, rest, api, ui})` and optionally `complete({argv, rest, api, ui})` → `[{value, label?, help?, keepOpen?}]` or strings. `argv` is shell-split, `rest` the raw text after the name; a completion `value` replaces the argument being typed, `keepOpen` adds a space for the next one. `ui.notice(text)` and `ui.show(markdown, {title?})` report back (`show`: a read-only, transitory panel inside the message box, titled with the command or `title`, closed by Escape, ✕ or sending; where it appears is up to the UI); errors thrown by `run` become a notice. **Help:** `help` is the one-line description; `usage` is markdown with examples (` ```\n/name example\n``` `), shown by `/help name`, `/name --help`, `-h` or `?` (the dispatcher answers these, `run` is not called); with `requiresArgs: true` a bare `/name` shows it too. Give every command examples: nobody should need the docs to use one |
| `ui.link` | `{title, href}` | a link in the sidebar (`/…` or `http(s):`) | – |

Every module but a toolbar or command one exports
```js
export function mount(host /* HTMLElement */, ctx) {
  // draw into host
  return { update(ctx) {}, destroy() {} }   // update: ctx changed (new related events, new props)
}
export const foldKey = (event) => event.payload.qid   // ui.renderer only, optional: group events
```
A module that throws shows a one-line error in its place.

Modules may be TypeScript (`module: 'panel.ts'`): the kernel serves `.ts` assets type-stripped
(erasable syntax only; imports between modules keep `.ts`). Types for `ctx` and `ctx.api` are in
`sdk/ui.ts` (`RendererCtx`, `ToolCardCtx`, `PanelCtx`, `CommandCtx`, `UiApi`); `npm run typecheck`
checks `plugins/*/ui/**/*.ts` with `tsconfig.ui.json`.

### `ctx.api` (the host API)
| member | |
|---|---|
| `session` | the open chat's id |
| `postEvent(kind, payload)` | append a user event of a kind some plugin accepts (`POST /sessions/:id/events`) |
| `fetch(path, init?)` | `fetch` for API routes (the cookie authenticates; adds `x-harness-request: 1` for writes) |
| `url(path)` | the path unchanged, for `<img>`, `<iframe>`, pdf.js: the cookie authenticates it (no token in URLs any more) |
| `openPanel(id, props?)` | show that tab, expanding the pane; a mounted panel gets `update` with the new props. Clears what the panel saved |
| `openChat(sessionId)` | switch the UI to that chat or feed (e.g. a notification card's link to its incident chat) |
| `openSettings(pluginId)` | open Settings → Plugins with that plugin's card expanded (e.g. a panel whose roots are not configured yet) |
| `closePanel(id?)` | collapse the pane if that panel (default: the caller) is the tab on screen |
| `savePanelState(state)` | panels only: remember JSON state for this chat. Not passed to `update`; the next mount (page reload, switching back to the chat) gets `{...lastOpenProps, ...state}` as props |
| `sendMessage(text, {images?, meta?, interrupt?})` | send a user message as if typed in the composer: the chat's current settings, a new chat if none is open. Idle it starts a run; during a run it waits for the current tool step unless `interrupt` stops that step. A failed send puts the text back in the box |
| `composer.attach({text?, images?, meta?})`, `composer.focus()` | add to the message box: text after what is typed, images as data URLs, `meta` = provenance chips sent with the message and recorded on the `user` event (never shown to the model) |
| `theme(name)` | a CSS variable of the app theme, e.g. `theme('muted')` |

### Slash commands
Typing `/` in the composer opens a popup of commands (↑/↓, Tab picks, Enter picks or runs, Escape closes). A command runs in the browser and is never sent to the model; images and uploads stay in the box. `//text` sends `/text` as a message; an unknown `/name` stays in the box with a notice. Built-ins (`web/src/builtins.ts`): `/help`, `/new` (`/clear`), `/fork`, `/title`, `/archive`, `/export`, `/model`, `/effort`, `/tools`, `/plugins`, `/compact`, `/context`, `/cost`, `/retry`, `/regen`, `/stop`, `/now`, `/upload`, `/approve`, `/deny`. Example plugin commands: `plugins/sandbox-git/ui/command.ts` (`/repos`), `plugins/scheduler/ui/cmd-*.ts` (`/schedule`, `/schedules`, `/unschedule`, with argument completion).

Tools open panels with an ephemeral event: `k.emit(session, 'ui.open', {panel, props})`.

**Icons** (`icon` of `ui.panel` / `ui.toolbar`): inline SVG markup, e.g. `'<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.35-4.35"/></svg>'`. Unless the markup sets them, it gets 16×16, `fill="none"`, `stroke="currentColor"`, stroke width 2, round caps, so it follows the theme. Scripts, `on*` handlers, `foreignObject` and non-`#` links are stripped (`web/src/Icon.tsx`). A short text or emoji still works but needs a font that has it.

The side pane folds to a strip of tab icons (state remembered in the browser); for each chat the active tab, last props and saved state of each panel survive a reload. The chat list on the left folds to a rail the same way.

Examples: `plugins/notify/ui/question.ts` (renderer with `foldKey`), `plugins/sandbox-files/ui/diff.ts`
(tool card), `plugins/sandbox-egress/ui/egress-event.js` (simplest renderer).

## Tool cards
`tool_call` + `approval_request` + `tool_result` events fold into one card per call: `status` = `pending` (approval requested) → `running` → `done|error|denied|cancelled|interrupted`.
`tool_result.data` may carry `{stdout, stderr, exitCode, durationMs, files:[{path,size,mime}]}`; files are fetched from `/code-exec/file` and shown inline
(images) or in a `<iframe sandbox="allow-scripts">` (html).
