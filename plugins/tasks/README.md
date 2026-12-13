# tasks

A plan of tasks for a chat, each with a **success condition the plugin judges in code**, the plan in
every request (so it survives compaction), and an **autopilot** that continues the plan inside what
a mandate allows.

A **core plugin** (needs `k`: events, tools, `tools.dispatch`, the `agent` service); in-process,
async-safe, off by default (`"default": false`). Needs agent-loop (service `agent` ≥ 1.1), uses
`notify` when enabled.

## The plan

`<dataDir>/tasks.json`, one plan per chat. Not in the chat log: writing it never closes a mandate's
approval window.

| Field | Meaning |
| --- | --- |
| `title` | what to do |
| `success` | `{tool, args, path, op, value}`: a **READ** tool, a path into its JSON result (`final.qwk`, `runs[0].loss`, `[-1]` the last element, `series["eval.qwk"]` a key with a dot in it), `op` one of `>= <= > < == != exists` |
| `after` | ids of earlier tasks that must be done first |
| `if` | `{task, outcome: "pass"\|"fail"}`: run only when that task's verdict came out so (else the task is skipped) |
| `maxRuns` | autopilot runs one attempt may use (default 3, at most 10) |

Statuses: `pending`, `running`, `waiting`, `done`, `failed`, `skipped`, `blocked`.

The agent drafts a plan with `task_plan`, or the user seeds one with the mandate draft. The user
approves it (Tasks panel; a seeded plan is approved together with its mandate). After that titles,
conditions, `after` and `if` are frozen. The agent only reports:

- `task_update {id, status: running | waiting | failed | blocked, note, wait}` for the **current**
  task (the first not ended). `waiting` names what will wake the chat (`wait.on` + `ref`, a run,
  sweep, sandbox or fetch id; optional `minutes` for one nudge).
- `task_check {id}`: the plugin calls the condition's tool itself, extracts the value, compares.
  Pass → `done`. A failed verdict → `failed`, and the plan ends unless a later task has
  `if: {task, outcome: "fail"}`. A tool error, a missing path or a value of the wrong type is a
  *hard failure*, not a verdict.
- `task_list`.

A condition's arguments are fixed when the plan is approved, so it cannot name a run that does not exist yet: use a tool that defaults to the most recent run (`trainer_metrics` without `run_id`). There is no way for the agent to say "done". A wake (`inject`) whose `run_id` or `data.*_id` matches
a waiting task's `ref` moves it back to `running`; a failing wake (status failure, exit code ≠ 0)
is a hard failure.

## Autopilot

Only when the chat's **mandate** carries `autopilot {runs, maxStepsPerRun}` (approved with the
mandate, narrow-only), the plan is approved and not paused. When a run ends and nothing is queued:

1. The plugin classifies how it ended (user stop or model error: pause and notify; out of steps: hard
   failure).
2. `decide()` (pure, `plan.ts`): abort on an unhandled failed task, stop on `blocked` or when the
   mandate's runs are used up, wait on `waiting` (costs no runs), hard failure → retry, else
   continue.
3. A continue is an ordinary run started by an `inject` with source `tasks`. Its text names the one
   task, its condition, the verdicts of the tasks it depends on and the last note. Tools mode capped
   to `ask` (`continueTools`), steps at most `maxStepsPerRun` (`agent.settings`).

Runs used = `inject` events with source `tasks` in the chat's log: nothing to lose on a restart.

### One retry after a hard failure

Hard: the run failed or ran out of steps, the check could not be evaluated, the agent marked the
task failed, the task has no verdict after `maxRuns`, a failing wake. A failed *verdict* is not.

The plugin records `startSeq` when the task goes `running`. On a hard failure it calls
`agent.rewind({from: startSeq, upto: now, note})`: the model no longer sees its own work on the
attempt (the user's messages stay; the log keeps everything). `note` is written by code: the reason
(at most 200 characters) and the side effects of the range listed from the log (non-READ tool calls).
Then it starts a `retry` run. If the range cannot be hidden (a summary covers it, another task
changed in it, no start point), the retry runs without a rewind and the message says so. A second
hard failure ends the plan and notifies. The retry runs count against the mandate's `autopilot.runs`.

## HTTP (`/api/tasks`)

`GET /:session`, `PUT /:session/plan {tasks, seed?}`, `POST /:session/approve`, `/pause {paused}`,
`/abort`, `/tasks/:id {status: pending|skipped|failed, note}`. All need the API token.

## Settings

`settleSeconds` (3), `continueTools` (`ask`, `off` or `inherit`), `overdueCheckSeconds` (60).

## Tests

`tests/tasks.test.mjs` (pure logic and a kernel with a scripted model), `tests/rewind.test.mjs`.
