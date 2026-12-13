/**
 * tasks plugin: a chat's plan of tasks with success conditions the plugin judges in code, the
 * context block that keeps the plan in front of the model, the task_* tools, and the autopilot that
 * starts the next run when the chat is idle.
 *
 * - The plan lives in `<dataDir>/tasks.json`, not in the chat log, so writing it never closes a
 *   mandate's approval window. It is drafted by the user (panel, or the mandate card) or by the
 *   agent (`task_plan`); once the user approves it the agent can no longer change it.
 * - The agent reports (`task_update`: running, waiting, failed, blocked) and asks for a verdict
 *   (`task_check`). `done` exists only as a passing verdict: the plugin dispatches the condition's
 *   READ tool itself and compares the value.
 * - Autopilot runs only with a mandate that grants `autopilot {runs, maxStepsPerRun}` (kernel/
 *   mandates.ts) and an approved, unpaused plan. The runs it starts are ordinary runs with the
 *   tools mode capped to `ask`, counted from the chat's own log. A hard failure (a run that failed,
 *   out of steps, a check that cannot be evaluated, the agent giving up, no verdict after maxRuns)
 *   gets one retry with the agent's work on the task hidden from the model (agent.rewind) and a
 *   reason the plugin wrote; a failed verdict does not.
 *
 * Example:
 *   task_plan {tasks: [{title: 'train lr 3e-5', success: {tool: 'trainer_metrics', args: {},
 *     path: 'final.qwk', op: '>=', value: 0.72}}]}   // user approves in the Tasks panel
 *   task_update {id: 't1', status: 'running'} ... task_check {id: 't1'}   // -> done or failed, by code
 */
import fs from 'node:fs'
import path from 'node:path'
import type { PluginApi } from '../../sdk/types.ts'
import type { ServerResponse } from 'node:http'
import {
  buildTasks,
  continueText,
  current,
  decide,
  empty,
  failedWake,
  judge,
  render,
  retryNote,
  retryText,
  say,
  settle,
  sideEffects,
  WAIT_ON,
} from './plan.ts'
import type { Plan, Task } from './plan.ts'

/* eslint-disable @typescript-eslint/no-explicit-any -- tool arguments and log payloads */

/**
 * Send a JSON response. Own helper, no harness import: the plugin also runs from a folder outside
 * the harness and in a plugin host, whose response object has writeHead and end.
 */
function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}
/** An error response shaped `{error: {message}}`. */
const fail = (res: ServerResponse, status: number, message: string) =>
  sendJson(res, status, { error: { message } })
/** A tool answer. */
const ok = (content: string) => ({ content })
/** A refused tool call. */
const no = (content: string) => ({ content, isError: true })

interface Cfg {
  settleSeconds: number
  continueTools: 'ask' | 'off' | 'inherit'
  overdueCheckSeconds: number
}
/** What the mandate grants (read from the chat's own `mandate` events). */
interface Auto {
  runs: number
  maxSteps: number
  used: number
}

export default {
  /** Plugin entry point. Async-safe: every `k` call and service method is awaited. */
  async setup(k: PluginApi<any>) {
    const cfg: Cfg = {
      settleSeconds: 3,
      continueTools: 'ask',
      overdueCheckSeconds: 60,
      ...k.config,
    }
    k.settings.effective(() => cfg)
    const agent = await k.services.get('agent')
    const notify = await k.services.optional('notify')
    const file = path.join(k.dataDir, 'tasks.json')
    const plans = new Map<string, Plan>()
    const locks = new Map<string, Promise<unknown>>()
    const timers = new Map<string, ReturnType<typeof setTimeout>>()
    const told = new Map<string, string>() // session -> the last stop reason we notified about

    // ---------------------------------------------------------------- persistence
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'))
      for (const [s, p] of Object.entries(j.plans ?? {})) {
        plans.set(s, p as Plan)
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        const aside = `${file}.broken-${Date.now()}`
        fs.renameSync(file, aside)
        k.logger.error(`tasks: tasks.json unreadable, moved to ${aside}; starting empty`, e)
      }
    }
    /** Write tasks.json atomically. */
    function save() {
      const tmp = `${file}.tmp`
      fs.writeFileSync(
        tmp,
        JSON.stringify({ version: 1, plans: Object.fromEntries(plans) }, null, 1),
      )
      fs.renameSync(tmp, file)
    }
    /** Run `fn` on the chat's plan, one at a time per chat; settles skips and saves. */
    function mutate<T>(session: string, fn: (p: Plan) => T | Promise<T>): Promise<T> {
      const run = (locks.get(session) ?? Promise.resolve()).then(async () => {
        const p = plans.get(session) ?? empty()
        const out = await fn(p)
        settle(p)
        p.updated = Date.now()
        plans.set(session, p)
        save()
        return out
      })
      locks.set(
        session,
        run.catch(() => undefined),
      )
      return run
    }
    /** An audit line in the chat's log (only for what the agent or the plugin did, never for user edits). */
    async function audit(session: string, payload: object) {
      try {
        await k.log.append(session, 'tasks.event', payload)
      } catch (e) {
        k.logger.warn(`tasks: could not log in ${session}`, e)
      }
    }
    /** Tell the user, once per reason. */
    async function tell(
      session: string,
      level: 'info' | 'warn' | 'critical',
      title: string,
      text: string,
    ) {
      if (told.get(session) === `${title}|${text}`) {
        return
      }
      told.set(session, `${title}|${text}`)
      await notify?.send?.({ level, title, text, session })
    }

    // ---------------------------------------------------------------- reading the chat
    /** Tool name -> tier, for validating conditions. */
    async function tiers() {
      return new Map<string, string>(
        ((await k.tools.list()) as any[]).map((t: any) => [t.name, t.tier] as [string, string]),
      )
    }
    /** What the chat's own mandate grants and how much autopilot is used (null: none). */
    async function autopilot(session: string): Promise<Auto | null> {
      const own = (await k.log.read(session, { kinds: ['mandate', 'inject'] })) as any[]
      const m = own.findLast((e) => e.kind === 'mandate')?.payload
      if (!m || m.status !== 'active' || !(m.expires > Date.now() / 1000) || !m.autopilot) {
        return null
      }
      const used = own.filter((e) => e.kind === 'inject' && e.payload?.source === 'tasks').length
      return { runs: m.autopilot.runs, maxSteps: m.autopilot.maxStepsPerRun, used }
    }
    /** What the user sees of a chat's plan. */
    async function view(session: string) {
      const plan = plans.get(session) ?? empty()
      const ap = await autopilot(session)
      return {
        plan,
        autopilot: ap && { ...ap, left: Math.max(0, ap.runs - ap.used) },
        decision: decide(plan, ap ? ap.runs - ap.used : null),
      }
    }

    // ---------------------------------------------------------------- context
    k.context.add({
      id: 'tasks',
      order: 40,
      /** The plan, when the chat has one. */
      system: async (session: string) => {
        const p = plans.get(session)
        if (!p?.tasks.length) {
          return ''
        }
        const ap = await autopilot(session)
        return render(p, ap)
      },
    })

    // ---------------------------------------------------------------- tools (READ: they change only the plan)
    /** Fetch a READ tool's result as parsed JSON, for a condition. */
    async function readValue(session: string, t: Task) {
      const c = t.success
      const spec = ((await k.tools.list()) as any[]).find((x: any) => x.name === c.tool)
      if (!spec) {
        return { error: `${c.tool} is not registered` }
      }
      if (spec.tier !== 'READ') {
        return { error: `${c.tool} is not a READ tool` }
      }
      const call = { id: `task-${t.id}-${Date.now().toString(36)}`, name: c.tool, args: c.args }
      const r: any = await k.tools.dispatch(session, call, { actor: 'tasks' })
      if (!r.ok) {
        return {
          error: `${c.tool} failed: ${String(r.content ?? '')
            .split('\n')[0]!
            .slice(0, 160)}`,
        }
      }
      let text = String(r.content ?? '')
      if (r.full_ref) {
        try {
          text = await k.log.blobs.getText(r.full_ref)
        } catch {
          /* the inline copy is all there is */
        }
      }
      try {
        return { call_id: call.id, result: JSON.parse(text) as unknown }
      } catch {
        return { error: `the result of ${c.tool} is not JSON` }
      }
    }
    /** The latest user or inject event of the chat: where the current run began. */
    async function runStart(session: string) {
      const ev = ((await k.log.readAll(session)) as any[]).findLast(
        (e) => e.kind === 'user' || e.kind === 'inject',
      )
      return ev?.seq as number | undefined
    }

    k.tools.register({
      name: 'task_plan',
      tier: 'READ',
      description:
        'Write or replace a DRAFT plan for this chat (only before the user approved one). Each task: ' +
        '{title, success: {tool: a READ tool, args, path into its JSON result (a.b[0].c, [-1] last, ["k.x"] odd keys), op: >= <= > < == != exists, value}, ' +
        'after?: [earlier task ids that must be done], if?: {task: earlier id, outcome: "pass"|"fail"} (run only ' +
        "when that task's verdict came out so, e.g. a retry with other settings when a run missed its target), " +
        'maxRuns?: autopilot runs one attempt may use (default 3)}. The user approves the plan in the Tasks panel.',
      parameters: {
        type: 'object',
        required: ['tasks'],
        properties: { tasks: { type: 'array', maxItems: 50, items: { type: 'object' } } },
      },
      /** Validate and store the draft. */
      run: async (a: { tasks: unknown }, ctx: any) => {
        const built = buildTasks(a.tasks, await tiers())
        if ('error' in built) {
          return no(built.error)
        }
        return mutate(ctx.session, (p) => {
          if (p.status === 'approved') {
            return no(
              'The user already approved a plan; you cannot change it. Say what should change.',
            )
          }
          p.tasks = built.tasks
          return ok(
            'Draft saved. It takes effect when the user approves it in the Tasks panel.\n' +
              render(p, null),
          )
        })
      },
    })

    k.tools.register({
      name: 'task_update',
      tier: 'READ',
      description:
        'Report on the CURRENT task of the approved plan: status running (you start it), waiting (something ' +
        'you started will wake this chat: give wait {on: run|sweep|sandbox|fetch|time|user, ref: its id, ' +
        'minutes?: nudge if nothing woke you by then}; then end your reply), failed (you cannot do it; note ' +
        'says why) or blocked (you need the user; note is your question). A task becomes done only through task_check.',
      parameters: {
        type: 'object',
        required: ['id', 'status'],
        properties: {
          id: { type: 'string' },
          status: { type: 'string', enum: ['running', 'waiting', 'failed', 'blocked'] },
          note: { type: 'string', maxLength: 1000 },
          wait: {
            type: 'object',
            required: ['on'],
            properties: {
              on: { type: 'string', enum: [...WAIT_ON] },
              ref: { type: 'string', maxLength: 100 },
              minutes: { type: 'number', minimum: 1, maximum: 10080 },
            },
          },
        },
      },
      /** Record the agent's report. */
      run: async (a: any, ctx: any) => {
        const start = a.status === 'running' ? await runStart(ctx.session) : undefined
        const out = await mutate(ctx.session, (p) => {
          if (p.status !== 'approved' || p.aborted || p.finished) {
            return { error: 'There is no approved, running plan in this chat.' }
          }
          const t = current(p)
          if (!t || t.id !== a.id) {
            return { error: `Work on ${t ? t.id : 'nothing'} now, not ${a.id}.` }
          }
          if (a.note !== undefined && String(a.note).length > 1000) {
            return { error: 'note is at most 1000 characters' }
          }
          if (a.status === 'waiting' && !WAIT_ON.includes(a.wait?.on)) {
            return { error: `waiting needs wait.on: ${WAIT_ON.join('|')}` }
          }
          if (a.status === 'blocked' && !a.note) {
            return { error: 'blocked needs a note: your question for the user' }
          }
          if (a.note !== undefined) {
            t.note = String(a.note)
          }
          if (a.status === 'failed') {
            // a hard failure: the plugin retries once or ends the plan once the chat is idle
            t.pendingFailure = `the agent gave up: ${String(a.note ?? 'no reason').slice(0, 160)}`
          } else {
            t.status = a.status
            if (a.status === 'waiting') {
              t.wait = {
                on: a.wait.on,
                ...(a.wait.ref ? { ref: String(a.wait.ref) } : {}),
                ...(a.wait.minutes ? { until: Date.now() + a.wait.minutes * 60_000 } : {}),
              }
            } else {
              delete t.wait
            }
            if (a.status === 'running' && t.startSeq === undefined && start !== undefined) {
              t.startSeq = start
            }
          }
          return { task: t.id, status: a.status }
        })
        if ('error' in out) {
          return no(out.error)
        }
        await audit(ctx.session, { task: out.task, status: out.status, by: 'agent', note: a.note })
        return ok(
          out.status === 'failed'
            ? `${out.task}: recorded. The plugin decides what happens next; end your reply.`
            : `${out.task} is ${out.status}.` +
                (out.status === 'waiting' ? ' End your reply now.' : ''),
        )
      },
    })

    k.tools.register({
      name: 'task_check',
      tier: 'READ',
      description:
        'Judge the success condition of the current task: the plugin runs its READ tool and compares the ' +
        'value. A pass makes the task done; a failed verdict ends it as failed (the plan goes on only if a ' +
        'later task runs `if` it fails). Call it when you believe the work is finished.',
      parameters: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
      /** Evaluate the condition and record the verdict. */
      run: async (a: { id: string }, ctx: any) => {
        const pre = plans.get(ctx.session)
        const cur = pre && pre.status === 'approved' ? current(pre) : undefined
        if (!cur || cur.id !== a.id) {
          return no(`Work on ${cur ? cur.id : 'nothing'} now, not ${a.id}.`)
        }
        const got = await readValue(ctx.session, cur)
        const j =
          'error' in got ? { pass: false, error: got.error } : judge(cur.success, got.result)
        const verdict = {
          pass: !!j.pass && !j.error,
          ...('value' in j ? { value: j.value } : {}),
          ...(j.error ? { error: j.error } : {}),
          ...('call_id' in got && got.call_id ? { call_id: got.call_id } : {}),
          at: Date.now(),
        }
        await mutate(ctx.session, (p) => {
          const t = p.tasks.find((x) => x.id === a.id)
          if (!t || t.status === 'done' || t.status === 'failed') {
            return
          }
          t.verdict = verdict
          delete t.wait
          if (verdict.error) {
            t.pendingFailure = `check failed: ${verdict.error}`
          } else if (verdict.pass) {
            t.status = 'done'
            delete t.pendingFailure
          } else {
            t.status = 'failed'
            t.reason = `condition not met: ${say(t.success)}, measured ${JSON.stringify(verdict.value)}`
          }
        })
        await audit(ctx.session, { task: a.id, verdict, by: 'tasks' })
        return verdict.error
          ? no(
              `Could not evaluate: ${verdict.error}. End your reply; the plugin decides what happens next.`,
            )
          : ok(
              `${a.id}: ${verdict.pass ? 'PASS' : 'FAIL'}, measured ${JSON.stringify(verdict.value)} (needs ${say(cur.success)}).` +
                (verdict.pass ? '' : ' The task ended as failed; end your reply.'),
            )
      },
    })

    k.tools.register({
      name: 'task_list',
      tier: 'READ',
      description: "The chat's task plan with statuses, verdicts and notes.",
      parameters: { type: 'object', properties: {} },
      /** Render the plan. */
      run: async (_a: unknown, ctx: any) => {
        const p = plans.get(ctx.session)
        return ok(
          p?.tasks.length ? render(p, await autopilot(ctx.session)) : 'No plan in this chat.',
        )
      },
    })

    // ---------------------------------------------------------------- wakes
    k.events.on('inject', async (ev: any) => {
      const p = ev.payload
      if (!p || p.source === 'tasks' || !plans.get(ev.session)) {
        return
      }
      const refs = new Set(
        [
          p.run_id,
          p.data?.run_id,
          p.data?.sweep_id,
          p.data?.sandbox_id,
          p.data?.fetch_id,
          p.data?.call_id,
        ]
          .filter(Boolean)
          .map(String),
      )
      const bad = failedWake(p)
      const woke = await mutate(ev.session, (plan) => {
        const hit = plan.tasks.filter(
          (t) => t.status === 'waiting' && t.wait?.ref && refs.has(t.wait.ref),
        )
        for (const t of hit) {
          t.status = 'running'
          delete t.wait
          t.note = `woken by ${p.source} ${p.event ?? ''}`.trim()
          if (bad) {
            t.pendingFailure = bad
          }
        }
        return hit.map((t) => t.id)
      })
      for (const id of woke) {
        await audit(ev.session, {
          task: id,
          status: 'running',
          by: p.source,
          why: 'woken',
          failure: bad,
        })
      }
    })

    // a seeded plan is approved together with the mandate it came with
    k.events.on('mandate', async (ev: any) => {
      if (ev.payload?.action !== 'approved') {
        return
      }
      await mutate(ev.session, (p) => {
        if (p.seeded && p.status === 'draft' && p.tasks.length) {
          p.status = 'approved'
          p.paused = false
        }
      })
    })

    // ---------------------------------------------------------------- autopilot
    /** After a run ends (debounced): classify how it ended, then decide what comes next. */
    function later(session: string, ms = cfg.settleSeconds * 1000) {
      clearTimeout(timers.get(session))
      const t = setTimeout(
        () => settleChat(session).catch((e) => k.logger.warn(`tasks: ${session}`, e)),
        ms,
      )
      t.unref?.()
      timers.set(session, t)
    }
    k.events.on('assistant', (ev: any) => plans.has(ev.session) && later(ev.session))
    k.events.on('error', (ev: any) => plans.has(ev.session) && later(ev.session))

    /** The `maxTools` and settings an autopilot run starts with. */
    async function runSettings(session: string, ap: Auto) {
      const base: any = await agent.settings(session)
      return { ...base, maxSteps: Math.min(Number(base.maxSteps) || ap.maxSteps, ap.maxSteps) }
    }
    /** Inject a run the plugin starts (counted from the log by its `tasks` source). */
    async function startRun(
      session: string,
      ap: Auto,
      event: string,
      run_id: string,
      text: string,
      data: object,
    ) {
      await agent.inject(
        session,
        {
          source: 'tasks',
          event,
          run_id,
          text,
          data,
          ...(cfg.continueTools === 'inherit' ? {} : { maxTools: cfg.continueTools }),
        },
        await runSettings(session, ap),
      )
    }

    /** How the chat's last run ended, then the autopilot's next move. */
    async function settleChat(session: string) {
      if ((await agent.running(session)) || (await agent.queued?.(session))) {
        return later(session, 2000)
      }
      const snap = plans.get(session)
      if (!snap || snap.status !== 'approved' || snap.aborted || snap.finished) {
        return
      }
      const events = (await k.log.readAll(session)) as any[]
      const lastSeq = events.at(-1)?.seq ?? 0
      let stop = ''
      await mutate(session, (p) => {
        const seen = p.seen ?? 0
        const cur = current(p)
        for (const e of events) {
          if (e.seq <= seen) {
            continue
          }
          if (e.kind === 'assistant' && e.payload?.aborted) {
            stop = 'you stopped the run'
          } else if (e.kind === 'error' && e.payload?.where === 'llm') {
            stop = `the model call failed: ${String(e.payload.message).slice(0, 160)}`
          } else if (
            e.kind === 'error' &&
            e.payload?.where === 'agent' &&
            /^Stopped after \d+ tool steps/.test(String(e.payload.message)) &&
            cur &&
            (cur.status === 'running' || cur.status === 'pending') &&
            !cur.pendingFailure
          ) {
            cur.pendingFailure = `ran out of steps: ${String(e.payload.message).slice(0, 80)}`
          }
        }
        p.seen = lastSeq
        if (stop) {
          p.paused = true
        }
      })
      if (stop) {
        await tell(
          session,
          'warn',
          'Task autopilot paused',
          `${stop}. Resume it in the Tasks panel.`,
        )
        return
      }
      const ap = await autopilot(session)
      const plan = plans.get(session)!
      const d = decide(plan, ap ? ap.runs - ap.used : null)
      if (d.act === 'continue' && ap) {
        const n = ap.used + 1
        await mutate(session, (p) => {
          const t = p.tasks.find((x) => x.id === d.task.id)
          if (t) {
            t.runs += 1
          }
        })
        await startRun(
          session,
          ap,
          'continue',
          `${d.task.id}:${n}`,
          continueText(plan, d.task, n, ap.runs),
          { task: d.task.id, n, of: ap.runs },
        )
      } else if (d.act === 'hard') {
        await hardFailure(session, d.task.id, d.reason, ap)
      } else if (d.act === 'abort') {
        await mutate(session, (p) => {
          p.aborted = d.why
        })
        await audit(session, { plan: 'aborted', why: d.why, by: 'tasks' })
        await tell(session, 'critical', 'Task plan ended', d.why)
      } else if (d.act === 'stop') {
        await tell(session, 'warn', 'Task autopilot stopped', d.why)
      } else if (d.act === 'done') {
        await mutate(session, (p) => {
          p.finished = 'all tasks ended'
        })
        await audit(session, { plan: 'finished', by: 'tasks' })
        await tell(session, 'info', 'Task plan finished', 'every task has ended')
      }
    }

    /** A hard failure of task `id`: the one retry (with a rewind), or the end of the plan. */
    async function hardFailure(session: string, id: string, reason: string, ap: Auto | null) {
      const plan = plans.get(session)!
      const t = plan.tasks.find((x) => x.id === id)!
      if (t.attempt >= 2 || !ap || ap.runs - ap.used < 1 || plan.paused) {
        const why =
          t.attempt >= 2
            ? 'the retry failed too'
            : !ap
              ? 'no autopilot to retry with'
              : 'no autopilot runs left'
        await mutate(session, (p) => {
          const x = p.tasks.find((y) => y.id === id)!
          x.status = 'failed'
          x.reason = `${reason} (${why})`
          delete x.pendingFailure
        })
        await audit(session, { task: id, status: 'failed', by: 'tasks', reason, why })
        later(session, 0) // nothing else will wake the plugin: decide the plan's end now
        return
      }
      const events = (await k.log.readAll(session)) as any[]
      const upto = events.at(-1)?.seq ?? 0
      const from = t.startSeq
      const effects = from === undefined ? [] : sideEffects(events, from, upto)
      let rewound = false
      let skip = ''
      if (from === undefined) {
        skip = 'no start point was recorded'
      } else if (
        events.some(
          (e) =>
            e.kind === 'tasks.event' && e.seq > from && e.payload?.task && e.payload.task !== id,
        )
      ) {
        skip = 'other tasks changed inside the range'
      } else {
        const r: any = await agent.rewind(session, {
          from,
          upto,
          note: retryNote(t, reason, effects, true),
          by: 'tasks',
        })
        rewound = !!r.ok
        skip = r.ok ? '' : String(r.reason)
      }
      const n = ap.used + 1
      await mutate(session, (p) => {
        const x = p.tasks.find((y) => y.id === id)!
        x.attempt = 2
        x.runs = 0
        x.status = 'running'
        delete x.wait
        delete x.verdict
        delete x.pendingFailure
        delete x.startSeq
        delete x.note
      })
      await audit(session, {
        task: id,
        retry: true,
        reason,
        rewound,
        ...(skip ? { notRewound: skip } : {}),
        by: 'tasks',
      })
      const text =
        (rewound
          ? ''
          : retryNote(t, reason, effects, false) + (skip ? ` (not rewound: ${skip})` : '') + '\n') +
        retryText(plan, t, n, ap.runs, reason)
      await startRun(session, ap, 'retry', `${id}:retry`, text, {
        task: id,
        n,
        of: ap.runs,
        rewound,
      })
    }

    // overdue waits: one nudge each, recorded on the task
    const tick = setInterval(async () => {
      for (const [session, plan] of plans) {
        for (const t of plan.tasks) {
          const u = t.wait?.until
          if (
            plan.status !== 'approved' ||
            t.status !== 'waiting' ||
            !u ||
            u > Date.now() ||
            t.nudged === u
          ) {
            continue
          }
          try {
            await mutate(session, (p) => {
              const x = p.tasks.find((y) => y.id === t.id)
              if (x) {
                x.nudged = u
              }
            })
            const ap = await autopilot(session)
            const text = `${t.id} "${t.title}" has waited past its deadline for ${t.wait!.on} ${t.wait!.ref ?? ''}.`
            if (ap && ap.runs - ap.used > 0 && !plan.paused && !(await agent.running(session))) {
              await startRun(
                session,
                ap,
                'overdue',
                `${t.id}:overdue:${u}`,
                `[tasks] ${text} Check on it (status tools); if it is still running, mark the task waiting again with a new deadline.`,
                { task: t.id },
              )
            } else {
              await tell(session, 'warn', 'A task is overdue', text)
            }
          } catch (e) {
            k.logger.warn(`tasks: overdue check of ${session}`, e)
          }
        }
      }
    }, cfg.overdueCheckSeconds * 1000)
    tick.unref?.()

    // ---------------------------------------------------------------- user routes
    const exists = async (session: string) => !!(await k.log.latest(session, 'session'))
    /** Wrap a route: a missing chat is 404, a thrown {status} keeps its status. */
    const guard =
      (fn: (req: any, res: any, c: any) => Promise<unknown> | unknown) =>
      async (req: any, res: any, c: any) => {
        try {
          if (!(await exists(c.params.session))) {
            return fail(res, 404, 'no such chat')
          }
          await fn(req, res, c)
        } catch (e) {
          fail(res, (e as any).status ?? 400, (e as Error).message)
        }
      }
    const refuse = (message: string, status = 409) => Object.assign(new Error(message), { status })

    k.http.route(
      'GET',
      '/:session',
      guard(async (_req, res, { params }) => sendJson(res, 200, await view(params.session))),
    )
    k.http.route(
      'PUT',
      '/:session/plan',
      guard(async (_req, res, { params, json }) => {
        const b = await json()
        const built = buildTasks(b.tasks, await tiers())
        if ('error' in built) {
          throw refuse(built.error, 400)
        }
        await mutate(params.session, (p) => {
          const untouched = p.tasks.every((t) => t.status === 'pending')
          if (p.status === 'approved' && !(b.replace && untouched)) {
            throw refuse('the plan is approved and started; abort it first')
          }
          p.tasks = built.tasks
          p.status = 'draft'
          p.seeded = !!b.seed
          delete p.aborted
          delete p.finished
          p.paused = false
        })
        sendJson(res, 200, await view(params.session))
      }),
    )
    k.http.route(
      'POST',
      '/:session/approve',
      guard(async (_req, res, { params }) => {
        await mutate(params.session, (p) => {
          if (!p.tasks.length) {
            throw refuse('there is no plan to approve')
          }
          p.status = 'approved'
          p.paused = false
        })
        sendJson(res, 200, await view(params.session))
      }),
    )
    k.http.route(
      'POST',
      '/:session/pause',
      guard(async (_req, res, { params, json }) => {
        const b = await json()
        await mutate(params.session, (p) => {
          p.paused = b.paused !== false
        })
        told.delete(params.session)
        later(params.session, 500)
        sendJson(res, 200, await view(params.session))
      }),
    )
    k.http.route(
      'POST',
      '/:session/abort',
      guard(async (_req, res, { params, json }) => {
        const b = await json()
        await mutate(params.session, (p) => {
          p.aborted = `ended by the user${b.reason ? ': ' + String(b.reason).slice(0, 200) : ''}`
        })
        sendJson(res, 200, await view(params.session))
      }),
    )
    k.http.route(
      'POST',
      '/:session/tasks/:id',
      guard(async (_req, res, { params, json }) => {
        const b = await json()
        if (!['pending', 'skipped', 'failed'].includes(b.status)) {
          throw refuse('the user may set pending (unblock), skipped or failed', 400)
        }
        await mutate(params.session, (p) => {
          const t = p.tasks.find((x) => x.id === params.id)
          if (!t) {
            throw refuse('no such task', 404)
          }
          t.status = b.status
          delete t.wait
          delete t.pendingFailure
          if (b.status === 'failed') {
            t.reason = String(b.note ?? 'set by the user').slice(0, 200)
          } else if (b.note !== undefined) {
            t.note = String(b.note).slice(0, 1000)
          }
        })
        told.delete(params.session)
        later(params.session, 500)
        sendJson(res, 200, await view(params.session))
      }),
    )

    // ---------------------------------------------------------------- lifecycle and UI
    /** Drop a deleted chat's plan. */
    const forget = (s: string) => {
      plans.delete(s)
      clearTimeout(timers.get(s))
      save()
    }
    k.lifecycle.on('session.deleted', forget)
    k.lifecycle.on('session.archived', (s: string) => clearTimeout(timers.get(s)))
    k.assets('ui')
    k.contribute('ui.panel', { id: 'tasks', title: 'Tasks', order: 55, module: 'panel.ts' })
    k.contribute('ui.renderer', { kind: 'tasks.event', module: 'event.ts' })
    k.onStop(() => {
      clearInterval(tick)
      timers.forEach((t) => clearTimeout(t))
    })
  },
}
