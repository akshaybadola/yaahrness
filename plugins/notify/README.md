# notify

One place for "tell the human". Other plugins call the `notify` service, and the agent calls the `notify` tool.

## Interfaces

| what | details |
|---|---|
| **services** | provides `notify`: `send({level, title, text?, session?, data?, source?})`, `addSender(fn)`, `session()`. `source` (who sends it: `train-ops`, `agent`…) shows on the card; `data.vm`, `data.run_id`, `data.rule` and `data.incident` (a chat id the card links to) are drawn when present |
| **tools** | `notify` (READ): message the user. `ask_user` (READ): ask a question and wait for the answer or a timeout (`timeout_s`, default 600). `{question, choices?, multi?, allow_other?}`: `multi` lets the user pick several choices (the answer is a list, returned joined with ", "), `allow_other: false` forbids free text. Several questions in one form: `{intro?, questions: [{id?, question, choices?, multi?, allow_other?, optional?}]}` (ids default `q1`, `q2`…); the result lists each question with its answer, `data.answers` is `{id: answer}` |
| **contributes** | `ui.renderer` `{kind: 'notify.question', module: 'question.js', also: ['notify.answer']}`: the web UI draws the question as an answer form (radio buttons, checkboxes, free text) and groups the answer onto it by `qid` (`foldKey`). `ui.renderer` `{kind: 'notify', module: 'notice.js'}`: each notification as a card (level colour and word, title, source, time, text, VM/run, links to the caller's chat and `data.incident` unless on screen) instead of a plain line. `assets:ui` serves `ui/*` |
| **log kinds** | `notify` in the notifications session, and in the caller's session when given; `notify.question` `{qid, question, choices, multi, allow_other}` (or `{qid, question, intro, questions: [...]}` for a form) in the asking session |
| **user events** | `notify.answer` `{qid, answer: string \| string[]}`, or `{qid, answers: {id: string \| string[]}}` for a form: a UI answers a question with `POST /api/sessions/:id/events` |
| **subscriptions** | `notify.answer` |
| **ephemeral events** | `notify` (same payload), for live UIs |
| **sessions** | one notifications session (`sessionTitle`), a **feed** (`meta.feed`: listed under Feeds in the web UI, no message box); its id is kept in `<dataDir>/state.json`. A session from before feeds is marked once (a `meta` event; un-marking it later is respected) |

## Delivery

No delivery channel ships yet. A channel is a sender:

```js
k.services.get('notify').addSender(async (n) => postToTelegram(`${n.level}: ${n.title}\n${n.text}`))
```

Sender errors are logged and never reach the caller.

Without a sender, notifications still reach the open web UI: ui-web shows a toast for each one (the global feed `GET /api/stream` carries a `notify` brief). A desktop popup while the browser is closed: the separate `notify-desktop` plugin (its own repo; loads through `pluginDirs`) adds a sender that calls `org.freedesktop.Notifications`.

## Configuration

| key | default | meaning |
|---|---|---|
| `sessionTitle` | `Notifications` | title of the notifications session |
