# ui-web
The browser UI (React + Vite, sources in `web/`). It is a client of the kernel HTTP API only (`docs/KERNEL_HTTP_API.md`, `docs/UI_CONTRACT.md`) — it has no private access to anything.

## Interfaces
| kind | name | details |
|---|---|---|
| permission | `http:root` | needed to serve the built app at `/` |
| routes | `ROOT /` | serves `dist/` (after `npm run build`) in standalone mode; under `npm run dev` Vite serves `web/` directly |
| | `POST /api/ui-web/import` | token. `{conversations:[…]}` (old localStorage chats / export files) → sessions; images become blobs |
| consumes | `GET /api/hello`, `/sessions*`, `/stream`, `/approvals/:id`, `/blobs/:sha`, `/contributions?point=ui.renderer`, `/assets/*`, `/api/agent-loop/sessions/:id/{message,wake,stop}`, `/api/code-exec/file`, `/api/llm/config` | |
| consumes (extension point) | `ui.renderer` | dynamic `import()` of plugin modules for custom event kinds |
| tools / services / policies / context / events / lifecycle | – | |
| files | `web/src/*` (sources), `dist/` (build output) | |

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
