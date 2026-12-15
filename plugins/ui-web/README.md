# ui-web
The browser UI (React + Vite, sources in `web/`). It is a client of the kernel HTTP API only (`docs/KERNEL_HTTP_API.md`, `docs/UI_CONTRACT.md`) — it has no private access to anything.

## Interfaces
| kind | name | details |
|---|---|---|
| permission | `http:root` | needed to serve the built app at `/` |
| routes | `ROOT /` | serves `dist/` (after `npm run build`) in standalone mode; under `npm run dev` Vite serves `web/` directly |
| | `GET /api/ui-web/search?q=&limit=` | token. sessions whose title or a user/assistant message contains every term → `{results:[{id, title, updated, hits:[{seq, kind, snippet}]}]}` (forks: own events only) |
| | `POST /api/ui-web/import` | token. `{conversations:[…]}` (old localStorage chats / export files) → sessions; images become blobs |
| consumes | `GET /api/hello`, `/sessions*`, `/stream`, `/approvals/:id`, `/blobs/:sha`, `/contributions`, `/assets/*`, `/api/agent-loop/sessions/:id/{message,wake,stop,compact,context,plugins}`, `/api/code-exec/file`, `/api/llm/config` | |
| consumes (extension points) | `ui.renderer`, `ui.panel`, `ui.toolcard`, `ui.toolbar`, `ui.link` | dynamic `import()` of plugin modules (docs/UI_CONTRACT.md): chat blocks for custom event kinds (grouped by `foldKey`), side-pane panels, parts of tool cards, composer buttons, sidebar links. Modules get `ctx.api` (`extensions.js`) |
| ephemeral (consumed) | `ui.open` | `{panel, props}`: opens a side-pane panel |
| feeds | sessions with `feed: true` (`GET /sessions`) | listed in a collapsed **Feeds** group under the chats (open state kept in this browser); a feed has no message box or stats line. Renamable, archivable and deletable like chats |
| renderer merge | `ui.renderer` `merge: true` | events of the same kind and `foldKey` share one block, updated in place (`events.js` `fold`) |
| host API | `openChat(id)` | plugin modules switch to a chat or feed (e.g. notification links) |
| toasts | `notify` pings on `GET /stream` | `Toasts.jsx` (model in `toasts.js`): a toast bottom right for each notification in any session, except in the open chat while the page is visible. Info fades after 6 s, warn after 10 s; critical and `ask_user` questions stay until closed. Critical ones toast even in the open chat; the browser setting *Toast notifications from the open chat too* (Settings → This browser, localStorage `harness.toasts.always`) does it for all. One toast per notification (notify logs it twice when it names a session; the copy in that session wins). Click opens the chat. At most 5 at once |
| tools / services / policies / context / events / lifecycle | – | |
| files | `web/src/*` (TypeScript sources, checked by `tsconfig.web.json`), `dist/` (build output) | |

Plugins (under the chat list) = per-session checkboxes for plugins that add tools or context; posts `agent-loop.plugins` `{disabled}` and applies from the next model call.
Header: a mode chip (or "modes: off" while agent-loop `modes.default` is unset) (Auto or pin a mode; posts `agent-loop.mode`) and a `view` button (the Agent view: what the model is offered now, plain text).

Regenerate = fork at the user message + wake. Stop = `POST …/stop`. Approve/deny/Always allow = `POST /api/approvals/:callId`.

## Example
```
npm run build && node kernel/serve.js        # standalone: the app is served at http://127.0.0.1:8787/
POST /api/ui-web/import {"conversations":[{"title":"Old","messages":[{"role":"user","content":"hi"}]}]}   -> {"ids":["..."]}
```

## Settings
| key | default | |
|---|---|---|
| `dist` | `dist/` | another build of the web app (relative to the project root) |

Disabling ui-web is allowed (after a confirmation): the kernel keeps serving the HTTP API, so any other client works.
