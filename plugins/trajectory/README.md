# trajectory
A viewer for agent trajectories. It reads a session's log and shows a timeline:
- user messages and model calls, with latency and tokens;
- tool calls, with arguments, approval, result, status and duration;
- watchdog and channel wakes, marked when the content is untrusted;
- model calls made by plugins (`llm_call`), summaries, and plugin events.

Totals sit on top. Steps can be filtered by type, problems or text, and expanded. Any model request can be rebuilt from the
log with agent-loop's dry replay, and two sessions (for example a live replay fork) can be diffed.

## Interfaces
| kind | name | details |
|---|---|---|
| routes | `GET /api/trajectory/` | the viewer page (no build step); `#<session id>` opens a session |
| | `GET /api/trajectory/sessions` | sessions, newest first |
| | `GET /api/trajectory/sessions/:id` | `{session, steps, stats}` built by `model.js` |
| contributes | `ui.link` | `{title: "Trajectories", href: "/api/trajectory/"}` |
| reads | session logs | `k.log.list`, `k.log.readAll` |
| tools / services / policies / context / lifecycle / subscribes | – | |
| files | – | |

Capabilities: sessions read, http routes, contribute `ui.link`. The page calls agent-loop's
`GET /api/agent-loop/sessions/:id/replay?seq=N` and `GET /api/agent-loop/diff?a=&b=` when agent-loop is enabled.

Step types: `user`, `model` (a `request` event; hidden by default), `reply`, `tool`, `wake` (`inject`), `plugin-model` (`llm_call`),
`summary`, `event` (any other kind), `error`.

## Example
```
curl -s localhost:5173/api/trajectory/sessions/mwg3x | jq '.stats'
{"modelCalls": 4, "tokens": {"prompt": 18234, "completion": 912, "cached": 0}, "tools": {"run_code": 3}, "toolErrors": 1, ...}
```
