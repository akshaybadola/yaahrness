# notify

One place for "tell the human". Other plugins call the `notify` service, and the agent calls the `notify` tool.

## Interfaces

| what | details |
|---|---|
| **services** | provides `notify`: `send({level, title, text?, session?, data?})`, `addSender(fn)`, `session()` |
| **tools** | `notify` (READ): message the user. `ask_user` (READ): ask a question and wait for the answer or a timeout (`timeout_s`, default 600) |
| **log kinds** | `notify` in the notifications session, and in the caller's session when given; `notify.question` `{qid, question, choices}` in the asking session |
| **user events** | `notify.answer` `{qid, answer}`: a UI answers a question with `POST /api/sessions/:id/events` |
| **subscriptions** | `notify.answer` |
| **ephemeral events** | `notify` (same payload), for live UIs |
| **sessions** | one notifications session (`sessionTitle`); its id is kept in `<dataDir>/state.json` |

## Delivery

No delivery channel ships yet. A channel is a sender:

```js
k.services.get('notify').addSender(async (n) => postToTelegram(`${n.level}: ${n.title}\n${n.text}`))
```

Sender errors are logged and never reach the caller.

## Configuration

| key | default | meaning |
|---|---|---|
| `sessionTitle` | `Notifications` | title of the notifications session |
