# UI contract

The web UI (`plugins/ui-web`) is a plugin like any other: it talks to the kernel only through the HTTP API in KERNEL_HTTP_API.md.
Any other UI (CLI, mobile, Slack bot…) can replace it by implementing the same calls.

## What a UI needs
1. `GET /hello` → token + plugin/tool list. `GET /sessions` → list.
2. Open a session: `GET /sessions/:id/events`, then `GET /sessions/:id/stream?since=<lastSeq>` (SSE). Fold events into messages (`ui-web/web/src/events.js` is the reference fold).
3. Send: `POST /agent-loop/sessions/:id/message`. Stop: `…/stop`. Approve/deny: `POST /approvals/:callId`.
4. Settings (provider, model, effort, tool mode) are UI state; they are sent with each message and recorded on the `user` event.

## Extension point `ui.renderer`: plugins draw their own event kinds
A plugin publishes
```js
k.assets('ui')                                                   // serves <plugin>/ui/* at /api/assets/<id>/
k.contribute('ui.renderer', { kind: 'x.egress', module: 'egress-event.js' })
```
and the module (plain ES module, no framework, no build step):
```js
export function mount(host /* HTMLElement */, ctx /* { event, session } */) {
  // draw into host
  return { update(ctx) {}, destroy() {} }
}
```
The UI loads contributions at start (`GET /contributions?point=ui.renderer`), `import()`s each module and mounts it for events of that kind
(`plugins/sandbox-egress/ui/egress-event.js` is the example). Browser modules run with the app's origin: only ship code you trust.

## Tool cards
`tool_call` + `approval_request` + `tool_result` events fold into one card per call: `status` = `pending` (approval requested) → `running` → `done|error|denied|cancelled|interrupted`.
`tool_result.data` may carry `{stdout, stderr, exitCode, durationMs, files:[{path,size,mime}]}`; files are fetched from `/code-exec/file` and shown inline
(images) or in a `<iframe sandbox="allow-scripts">` (html).
