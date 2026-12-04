# scheduler

Run something in a chat later, or repeatedly: a **prompt** to the agent, a **wake**, a **tool
call**, or a **plugin action**. Jobs can run once (`in 20m`, `at 09:00`, `at 2026-12-05 09:00`) or
repeat (`every 1h`, `daily 09:00`, `weekdays 09:00`, `cron 0 9 * * 1-5`). The user schedules jobs
with `/schedule` or the HTTP API, the agent with the `schedule_create` tool, and other plugins
through the `scheduler` service.

A **core plugin**: it needs the `k` API (lifecycle hooks, policies, event subscriptions,
`tools.dispatch`, the `agent` service), so it ships in the harness's `plugins/` and runs in-process
(DESIGN.md, "Where a plugin lives"). Its own folder: no imports from the harness (its own
`sendJson`), `croner` from the root `package.json`. It is async-safe (every `k` call awaited; no
`log.open` or `events.onEphemeral`), so it also loads in a plugin host. Off by default
(`"default": false`): enable `scheduler` in `plugins.enabled`. Needs agent-loop (service `agent`
≥ 1.1, for `settings()`) and uses `notify` when it is enabled.

## Interfaces

| what | details |
|---|---|
| **requires** | `agent` (agent-loop): `inject`, `wake`, `stop`, `running`, `settings` |
| **optional** | `notify`: a ping when a scheduled run waits for approval |
| **provides (service)** | `scheduler`: `action(name, {describe?, run(args, {session, job, run})})` → unregister fn; `actions()`; `create(req)` (as the user, same checks); `list(session?)`; `cancel(id)` |
| **tools** | `schedule_create` (**APPROVE**: always asks; the card shows the next run times), `schedule_list` (READ), `schedule_cancel` (ACT; only the calling chat's jobs) |
| **policies** | `scheduler-tools-mode` (enforces a job's `tools: ask \| off` during its run), `scheduler-preview` (puts "schedule every 1h; next: …" on the `schedule_create` approval card) |
| **subscriptions** | `inject` (marks a scheduled run as started), `approval_request` (applies `on_approval`), `approval` (clears approval timeouts). The end of a scheduled run is found by polling `agent.running()` once a second (ephemeral events are not available in a plugin host) |
| **lifecycle** | `session.archived` (pause the chat's jobs), `session.restored` (resume them), `session.deleted` (remove them, with a record) |
| **log kinds** | `scheduler.created`, `scheduler.fired`, `scheduler.failed`, `scheduler.skipped`, `scheduler.removed`, `scheduler.paused`, `scheduler.resumed` (payloads below); the prompt itself is an `inject` event `{source: 'scheduler', event: <job id>, run_id: '<job id>:<run>', text, data: {job, run, due, depth, tools}}` |
| **contributes** | `ui.renderer` for each `scheduler.*` kind (`event.js`: one muted "⏰ …" line); `ui.command` `/schedule`, `/schedules`, `/unschedule` (`cmd-*.js`); `assets:ui` serves `ui/*` |
| **state** | `<dataDir>/jobs.json`: `{jobs, removed}` (the last `keepRemoved` removed jobs, with reason). Written atomically; an unreadable file is moved aside (`jobs.json.broken-<time>`) and logged, never overwritten |

### Routes

| route | |
|---|---|
| `GET /api/scheduler/jobs` | `?session=` one chat, `?removed=1` also the removed jobs with reason → `{jobs, removed?}` |
| `POST /api/scheduler/jobs` | token. Create (body below) → 201 `{job, warnings}`; 400 with the reason when refused |
| `DELETE /api/scheduler/jobs/:id` | token. Cancel (`removed`, reason `cancelled`, by `user`) |
| `POST /api/scheduler/jobs/:id/run` | token. Run now (counts as a run, `manual: true`); the schedule is unchanged |
| `POST /api/scheduler/jobs/:id/pause` | token. Pause (`paused: 'user'`) |
| `POST /api/scheduler/jobs/:id/resume` | token. Resume a job the user paused; runs that fell in between are skipped |
| `GET /api/scheduler/actions` | plugin actions that are registered `{actions: [{name, describe}]}` |

Job request (`POST /jobs`, `schedule_create`, `service.create`):

| field | default | meaning |
|---|---|---|
| `session` | (the calling chat for the tool) | the chat the job runs in |
| `when` | required | `in 20m` · `at 09:00` · `at 2026-12-05 09:00` (ISO, offset optional) · `every 1h` · `daily 09:00` · `weekdays 09:00` · `cron <5 or 6 fields>`. Durations: `s m h d w`, combined (`1h30m`) |
| `prompt` | | shorthand for `action: {type: 'prompt', text}` |
| `action` | | `{type: 'prompt', text, tools?}` · `{type: 'wake'}` · `{type: 'tool', name, args}` · `{type: 'plugin', name, args}` |
| `tools` | `chat` | prompt jobs: `chat` (the chat's mode at run time), `ask`, `off`. `auto` is refused (see Permissions) |
| `max_runs` | 1 for one-off jobs | stop after N runs (`removed`, reason `completed`) |
| `until` | | ISO time or a duration from now (`8h`): no run after it (`removed`, reason `expired`) |
| `if_busy` | `queue` | prompt jobs when the agent is running: `queue` (the inject waits until the run ends) or `skip` (logged). Wake jobs always skip when busy. Tool and plugin jobs do not wait for the agent |
| `missed` | `once` for one-off, `skip` for repeating | what to do with runs missed while the harness was down (see Missed runs) |
| `max_late` | | with `missed: once`: give up (skip) if later than this (`2h`) |
| `on_approval` | `wait`; `deny` for repeating tool jobs | `wait`, `deny`, or `timeout <duration>` / `{timeout: seconds}` (see Approvals) |
| `tz` | config `timezone` (UI: the browser's) | IANA zone for `at`, `daily`, `weekdays`, `cron` |

## Slash commands

```
/schedule in 20m check job r1 and summarize
/schedule at 2026-12-05 09:00 standup summary of yesterday
/schedule every 1h --max 12 --tools ask poll the trainer
/schedule weekdays 09:00 --missed skip summarize yesterday's runs
/schedule cron "0,30 9-18 * * 1-5" --skip-busy check the egress log
/schedule every 10m --tool trainer_status --args '{"run":"r1"}' --max 30
/schedule in 1h --plugin sandbox-git.export --args '{"repo":"x"}'
/schedule in 30m --wake
/schedules            this chat's jobs: next run, what it does, runs, who made it
/schedules all        every chat
/schedules removed    removed jobs and why
/unschedule <id|all>  (Tab completes this chat's job ids)
```

Help with examples in the composer: `/schedule help`, `/schedule --help`, a bare `/schedule`, or
`/help schedule` (the text is `ui/usage.js`, contributed as each command's `usage`).

Options: `--max N`, `--until T`, `--tools ask|off`, `--skip-busy`, `--missed once|skip`,
`--max-late D`, `--on-approval wait|deny|<duration>`, `--tool NAME`, `--plugin NAME`,
`--args JSON`, `--wake`. Everything after the options is the prompt.

## What a job can do

| action | runs as | reaches plugins |
|---|---|---|
| `prompt` | `agent.inject(...)`: an ordinary agent run on an `inject` event | indirectly: every tool that is on in the chat (sandbox, git, discovery, trainer…), through the same dispatcher, policies and approvals as a typed message |
| `wake` | `agent.wake(...)` (like `/retry`) | same as a prompt |
| `tool` | `k.tools.dispatch(session, {id: 'sched-<job>-<run>', name, args}, {actor: 'scheduler'})` | directly, without a model call: cheap and deterministic. Logged `tool_call` → validation → policies → approval → `tool_result`, exactly like a call from the model. Works for tools of every runtime (in-process, plugin host, process) |
| `plugin` | a function the plugin registered with `scheduler.action(...)` | directly, inside that plugin, with that plugin's own capabilities and confinement |

Plugin actions are meant for in-process plugins with something that is not a tool. A plugin in a
plugin host or a process plugin should expose a tool and be scheduled as a `tool` job; that works
in every runtime and goes through the dispatcher. Plugin actions run **without** the approval flow,
so only the user can schedule them (`schedule_create` refuses them) and a plugin should register
only what is safe to run unattended.

UI-only slash commands (`/export`, `/upload`, `/model`…) cannot be scheduled: nothing runs in the
browser when a job fires.

## Permissions

**A job never carries a permission.** It stores what to do, and everything is checked when it
fires, against the state at that moment, as if the user had typed it then:

- Tools mode, policies, approvals, "always allow" grants, plugin switches (`agent-loop.plugins`),
  folder access (`plugins.approvedMounts`) and capabilities are all evaluated per run. Revoking
  something affects every job from then on; nothing is grandfathered.
- A permission that is missing at run time makes the run fail the way it would interactively, and
  the run is logged as `scheduler.failed {id, run, reason}`. Examples: a tool needs a folder its
  plugin has not been approved for (approving folders needs the user and a restart, so it cannot
  happen at run time); the tool's plugin is switched off in the chat (dispatched as `unavailable`,
  refused and logged).
- **Tools mode can only get stricter.** `tools: ask` makes every non-READ tool in the scheduled run
  ask (policy `scheduler-tools-mode` returns `approve`; any approve wins over the approvals
  plugin's allow), `tools: off` runs the agent without tools (and the policy denies any call).
  `auto` is refused: the approvals plugin reads the mode from the chat's latest `user` event and a
  policy cannot turn an "ask" into an "allow", and an agent must not be able to schedule itself into
  unattended auto-run in a chat set to "ask first". A job whose tools follow the chat (`chat`) gets
  `auto` only if the user set the chat to auto.
- When a job is created, a `tool` job is checked: the tool exists, required arguments are present,
  unknown ones are refused when the schema says so. Warnings (not errors) when the tool's plugin is
  switched off in the chat, or the tool is ACT/APPROVE (runs may need approval).
- **Not done yet:** warning at creation when the tool's plugin has folder requests nobody has
  approved (PLAN.md). Until then such a job fails at run time with the plugin's own error.

## Approvals when nobody is there

A scheduled run (a prompt or wake run, from its `inject` until the run finishes; or a tool job's
call) that hits an approval follows the job's `on_approval`:

| `on_approval` | what happens |
|---|---|
| `wait` (default) | the call waits as usual: the card is in the chat and in the request dialog (`GET /approvals`), so it can be approved later from any chat. With `notify` enabled the user also gets a ping |
| `deny` (default for repeating tool jobs) | give up at once: a tool job's call is aborted, a prompt/wake run is stopped (`agent.stop`). Logged `scheduler.failed` "… needs approval; nobody is asked for scheduled runs (on_approval: deny)". Repeating jobs never pile up waiting calls |
| `timeout D` | wait up to D, then give up as with `deny` ("no answer within D") |

"Always allow" answers (`remember`) still apply, so a trusted job runs without stopping. A message
the user types while a scheduled run is going joins that run and is under the same rules until it
ends.

## Missed runs (downtime, sleep)

Jobs are checked at start-up (after `startupDelaySeconds`, so other plugins have registered their
actions) and whenever the timer fires. A timer that fires late (the computer slept, the event loop
was blocked) is handled the same way as a restart.

- Late by at most `graceSeconds` (default 300: a restart, a busy machine): the run happens normally.
- Later than that, by the job's `missed` policy:
  - `once` (default for one-off jobs): **one** catch-up run now. A prompt says so:
    "(Scheduled for 2026-12-05 09:00 (Asia/Calcutta); running 3h late because the harness was not
    running.) …", and `scheduler.fired` has `catchup: true, late_ms`. With `max_late` set and passed,
    it is skipped instead.
  - `skip` (default for repeating jobs): no run. `scheduler.skipped {reason: "missed: the harness was
    not running (or the computer slept)", missed: <count>, due, late_ms, policy}`.
- Either way the next run is the first one after now: **a job never fires several times in a row**
  to catch up. A repeating job keeps its grid (`every 1h` from 10:00 stays on the hour, no drift).

Queued injects are in agent-loop's memory: a prompt that was queued behind a busy run when the
kernel stopped is lost (its `scheduler.fired` is logged; the job is not re-run).

## Archived and deleted chats

Archiving does not delete a chat, so its jobs are kept:

| event | jobs | logged |
|---|---|---|
| chat **archived** | paused (`paused: 'archived'`) | `scheduler.paused {reason: 'chat archived'}` in the chat (before its log moves), kernel log |
| chat **restored** | resumed; runs that fell while it was archived are **skipped** (archiving was deliberate, so no catch-up), the next run is the first after now. A one-off whose time passed is removed | `scheduler.resumed {reason: 'chat restored (was archived)', skipped}` or `scheduler.removed {reason: 'expired while archived'}` |
| chat **deleted** (live or archived) | removed | the chat's log is gone, so: kernel log line "scheduler: removed job … (session deleted)" and a record in `jobs.json` `removed` (`/schedules removed`, `GET /jobs?removed=1`) with `reason: 'session deleted'` |
| chat **not live at run time** (archived or deleted while the scheduler was off) | paused (`paused: 'unavailable'`), kept | kernel log warning; restoring the chat resumes it, `/unschedule` removes it |
| chat **forked** | jobs stay with the original chat | |
| scheduler **switched off in the chat** | runs skipped, the schedule goes on | `scheduler.skipped {reason: 'scheduler is switched off in this chat'}` |

Every removal is logged with its reason: `cancelled` (by `user` or `agent`), `completed`
(`max_runs` reached or a one-off ran), `expired` (`until` passed), `expired while archived`,
`session deleted`.

## Event payloads

| kind | payload |
|---|---|
| `scheduler.created` | the job summary (`id, schedule, next_text, upcoming, action, created_by, max_runs, until, missed, on_approval, depth…`) and `warnings` |
| `scheduler.fired` | `{id, run, action, due, catchup?, late_ms?, missed?, manual?}` |
| `scheduler.failed` | `{id, run, reason}` |
| `scheduler.skipped` | `{id, reason, due, missed?, late_ms?, policy?}` |
| `scheduler.removed` | `{id, reason, by, runs}` |
| `scheduler.paused` / `scheduler.resumed` | `{id, reason, skipped?}` |

## Limits

- Repeating jobs run at most every `minIntervalSeconds` (default 60; cron is checked on its first
  two runs). At most `maxJobsPerSession` (20) jobs per chat.
- Jobs the agent creates: always approved by the user (`schedule_create` is APPROVE), only in the
  calling chat, repeating ones need `max_runs` or `until`, no plugin actions, no `tools: auto`.
- Chains: a scheduled run that schedules another job makes a chain; its depth is carried on the
  job and the inject (`data.depth`). Past `maxChain` (3) `schedule_create` refuses.

## Configuration

| key | default | meaning |
|---|---|---|
| `timezone` | the server's | zone for `at` / `daily` / `weekdays` / cron when the request has no `tz` |
| `graceSeconds` | 300 | late by at most this: run normally |
| `maxJobsPerSession` | 20 | |
| `minIntervalSeconds` | 60 | shortest repeat interval |
| `maxChain` | 3 | how deep scheduled runs may schedule further jobs |
| `startupDelaySeconds` | 3 | first check after start |
| `keepRemoved` | 200 | removed jobs kept in `jobs.json` |
