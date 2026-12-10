/**
 * scheduler plugin: run a prompt, a wake, a tool call or a plugin action in a chat at a set time,
 * after a delay, or repeatedly (every N, cron). Jobs are kept in `<dataDir>/jobs.json` and checked
 * at start-up; what each job did is logged in its chat as `scheduler.*` events (README.md has the
 * full rules: missed runs, archived and deleted chats, permissions, approvals).
 *
 * Example:
 *   POST /api/scheduler/jobs {"session":"s1","when":"every 1h","prompt":"check the training loss","max_runs":12}
 *   /schedule in 20m summarize what the trainer printed            (slash command)
 *   schedule_create {"when":"in 20m","prompt":"check job r1"}        (agent tool, always asks)
 *   const sched = k.services.get('scheduler')
 *   sched.action('sandbox-git.export', { describe: 'export a repo', run: async (args, ctx) => {...} })
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import {
  decide,
  describeWhen,
  fmtDuration,
  fmtTime,
  nextAfter,
  parseDuration,
  parseWhen,
  upcoming,
} from './schedule.ts'
import type { When } from './schedule.ts'
import { USAGE } from './ui/usage.ts'
import type { ServerResponse } from 'node:http'
import type { SchedulerAction, SchedulerService } from '../../sdk/services.ts'
import type { PluginApi, PluginEvent, ToolContext } from '../../sdk/types.ts'

/* eslint-disable @typescript-eslint/no-explicit-any -- job requests and actions come as JSON from
   routes, tools and jobs.json; build() and buildAction() check them */

/** plugins.config.scheduler */
interface SchedulerConfig {
  graceSeconds?: number
  maxJobsPerSession?: number
  minIntervalSeconds?: number
  maxChain?: number
  startupDelaySeconds?: number
  keepRemoved?: number
  timezone?: string
}

/** A stored job (jobs.json). */
interface Job {
  id: string
  session: string
  spec: string
  when: When
  tz: string
  /** {type: 'prompt'|'wake'|'tool'|'plugin', ...} (buildAction) */
  action: any
  createdBy: 'user' | 'agent'
  createdAt: number
  next: number | null
  runs: number
  maxRuns: number | null
  until: number | null
  ifBusy: 'queue' | 'skip'
  missed: 'once' | 'skip'
  maxLateMs: number | null
  /** `wait` | `deny` | `{timeout: seconds}` */
  onApproval: OnApproval
  /** why it is paused ('user', 'unavailable', …) */
  paused: string | null
  /** when it last ran (epoch ms) */
  last: number | null
  depth: number
  [k: string]: unknown
}

type OnApproval = 'wait' | 'deny' | { timeout: number }

/** A run of a job: its number (1, 2, …). */
type Run = number

const MAX_TIMER = 2 ** 31 - 1 // setTimeout fires at once for longer delays
const ACTIONS = ['prompt', 'wake', 'tool', 'plugin']
const TOOLS_MODES = ['chat', 'ask', 'off']

/**
 * Send a JSON response. Own helper, no harness import: the plugin also runs from a folder outside
 * the harness and in a plugin host, whose response object has writeHead and end.
 */
function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

export default {
  /**
   * Plugin entry point. Async-safe: every `k` call and service method is awaited, so the same code
   * runs in-process and in a plugin host (where they return Promises and `log.open` and
   * `events.onEphemeral` do not exist).
   */
  async setup(k: PluginApi<SchedulerConfig>) {
    const cfg = {
      graceSeconds: 300,
      maxJobsPerSession: 20,
      minIntervalSeconds: 60,
      maxChain: 3,
      startupDelaySeconds: 3,
      keepRemoved: 200,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      ...k.config,
    }
    k.settings.effective(() => cfg)
    const agent = await k.services.get('agent')
    const notify = await k.services.optional('notify')
    const file = path.join(k.dataDir, 'jobs.json')
    const state = load()
    const actions = new Map<string, Required<SchedulerAction>>() // plugin actions: name -> {describe, run}
    const active = new Map<string, { job: Job; run: Run }>() // session -> a scheduled prompt/wake run in progress
    const toolCalls = new Map<string, { job: Job; run: Run; ctl?: AbortController }>() // call id -> a scheduled tool call
    const waiting = new Map<string, ReturnType<typeof setTimeout>>() // call id -> timeout (onApproval: {timeout})
    let timer: ReturnType<typeof setTimeout> | null = null
    let started = false

    // ---------------------------------------------------------------- persistence

    /** Read jobs.json ({jobs, removed}); a broken file is kept aside, not overwritten. */
    function load(): { jobs: Job[]; removed: Array<Record<string, unknown>> } {
      try {
        const s = JSON.parse(fs.readFileSync(file, 'utf8'))
        return { jobs: s.jobs || [], removed: s.removed || [] }
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
          const aside = `${file}.broken-${Date.now()}`
          fs.renameSync(file, aside)
          k.logger.error(`scheduler: jobs.json unreadable, moved to ${aside}; starting empty`, e)
        }
        return { jobs: [], removed: [] }
      }
    }

    /** Write jobs.json atomically. */
    function save() {
      const tmp = `${file}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(state, null, 1))
      fs.renameSync(tmp, file)
    }

    /** Append a scheduler event to a chat (never rejects; a chat that is gone is only logged). */
    async function log(session: string, kind: string, payload: object) {
      try {
        await k.log.append(session, `scheduler.${kind}`, payload)
      } catch (e) {
        k.logger.warn(`scheduler: could not log ${kind} in ${session}`, e)
      }
    }

    /** Is the chat live? (`log.latest` works in every runtime; `log.open` not in a host.) */
    const exists = async (session: string) =>
      !!session && !!(await k.log.latest(session, 'session'))

    /** What a list or an event shows of a job. */
    function summary(j: Job) {
      return {
        id: j.id,
        session: j.session,
        spec: j.spec,
        schedule: describeWhen(j.when),
        tz: j.tz,
        action: j.action,
        created_by: j.createdBy,
        next: j.next,
        next_text: j.next ? fmtTime(j.next, j.tz) : null,
        upcoming: j.paused
          ? []
          : upcoming(j.when, Date.now(), 3, j.until).map((t) => fmtTime(t, j.tz)),
        runs: j.runs,
        max_runs: j.maxRuns ?? null,
        until: j.until ?? null,
        if_busy: j.ifBusy,
        missed: j.missed,
        max_late_s: j.maxLateMs != null ? j.maxLateMs / 1000 : null,
        on_approval: j.onApproval,
        paused: j.paused || null,
        last: j.last || null,
        depth: j.depth,
      }
    }

    /**
     * Remove a job and keep a record of why (jobs.json `removed`, the chat's log when it still
     * exists, and the kernel log, which is the only record for a deleted chat).
     */
    function remove(j: Job, reason: string, by = 'scheduler') {
      state.jobs = state.jobs.filter((x: any) => x !== j)
      state.removed.push({ ...summary(j), reason, by, at: Date.now() })
      state.removed = state.removed.slice(-cfg.keepRemoved)
      if (reason !== 'session deleted') {
        log(j.session, 'removed', { id: j.id, reason, by, runs: j.runs })
      }
      k.logger.info(`scheduler: removed job ${j.id} (${reason}) in session ${j.session}`, {
        by,
        runs: j.runs,
      })
    }

    // ---------------------------------------------------------------- creating jobs

    /**
     * Validate a request and build a job (not stored yet).
     */
    async function build(
      req: any,
      { by, depth = 0 }: { by: 'user' | 'agent'; depth?: number },
    ): Promise<{ job: Job; warnings: string[] }> {
      const now = Date.now()
      if (!(await exists(req.session))) {
        throw bad(`no such chat: ${req.session}`)
      }
      if (state.jobs.filter((j) => j.session === req.session).length >= cfg.maxJobsPerSession) {
        throw bad(`this chat already has ${cfg.maxJobsPerSession} jobs (maxJobsPerSession)`)
      }
      const tz = req.tz || cfg.timezone
      let when: When
      try {
        when = parseWhen(req.when, { now, tz })
      } catch (e) {
        throw bad((e as Error).message)
      }
      if (when.type === 'every' && when.everyMs < cfg.minIntervalSeconds * 1000) {
        throw bad(`repeating jobs run at most every ${cfg.minIntervalSeconds}s`)
      }
      if (when.type === 'cron') {
        const [a, b] = upcoming(when, now, 2)
        if (a && b && b - a < cfg.minIntervalSeconds * 1000) {
          throw bad(`repeating jobs run at most every ${cfg.minIntervalSeconds}s`)
        }
      }
      const repeating = when.type !== 'once'
      const maxRuns = req.max_runs != null ? Number(req.max_runs) : null
      if (maxRuns != null && !(Number.isInteger(maxRuns) && maxRuns > 0)) {
        throw bad('max_runs must be a positive whole number')
      }
      let until: number | null = null
      if (req.until) {
        until = /^\d+(\.\d+)?[smhdw]/.test(req.until)
          ? now + parseDuration(req.until)
          : new Date(req.until).getTime()
        if (!(until > now)) {
          throw bad(`until must be in the future: ${req.until}`)
        }
      }
      if (by === 'agent' && repeating && maxRuns == null && until == null) {
        throw bad('a repeating job created by the agent needs max_runs or until')
      }
      const action = buildAction(req, by)
      const missed = req.missed || (repeating ? 'skip' : 'once')
      if (!['once', 'skip'].includes(missed)) {
        throw bad('missed must be "once" or "skip"')
      }
      const ifBusy = req.if_busy || 'queue'
      if (!['queue', 'skip'].includes(ifBusy)) {
        throw bad('if_busy must be "queue" or "skip"')
      }
      const onApproval = parseOnApproval(req.on_approval, action, repeating)
      const next = nextAfter(when, now - 1, until ?? undefined)
      if (next == null) {
        throw bad('this schedule never runs (until is before the first run)')
      }
      const warnings: string[] = []
      if (action.type === 'tool') {
        warnings.push(...(await checkTool(req.session, action)))
      }
      const job: Job = {
        id: `j-${crypto.randomBytes(4).toString('hex')}`,
        session: req.session,
        spec: String(req.when).trim(),
        when,
        tz,
        action,
        createdBy: by,
        createdAt: now,
        next,
        runs: 0,
        maxRuns: maxRuns ?? (repeating ? null : 1),
        until,
        ifBusy,
        missed,
        maxLateMs: req.max_late ? parseDuration(req.max_late) : null,
        onApproval,
        paused: null,
        last: null,
        depth,
      }
      return { job, warnings }
    }

    /** An Error that becomes a 400 response. */
    const bad = (message: string) => Object.assign(new Error(message), { status: 400 })

    /** Build and check the job's action. Plugin actions are for the user only. */
    function buildAction(req: any, by: 'user' | 'agent'): any {
      const a = req.action || (req.prompt != null ? { type: 'prompt', text: req.prompt } : null)
      if (!a || !ACTIONS.includes(a.type)) {
        throw bad(`give a prompt, or an action of type ${ACTIONS.join(', ')}`)
      }
      if (a.type === 'prompt') {
        const text = String(a.text || '').trim()
        if (!text) {
          throw bad('the prompt is empty')
        }
        const tools = a.tools || req.tools || 'chat'
        if (!TOOLS_MODES.includes(tools)) {
          // "auto" is refused on purpose: a job may only make tool use stricter than the chat
          throw bad(`tools must be ${TOOLS_MODES.join(', ')} (a job cannot loosen the chat's mode)`)
        }
        return { type: 'prompt', text, tools }
      }
      if (a.type === 'wake') {
        return { type: 'wake' }
      }
      if (a.type === 'tool') {
        if (!a.name) {
          throw bad('a tool action needs a name')
        }
        return { type: 'tool', name: a.name, args: a.args || {} }
      }
      if (by !== 'user') {
        throw bad('only the user can schedule plugin actions')
      }
      if (!actions.has(a.name)) {
        throw bad(
          `no plugin action "${a.name}" (registered: ${[...actions.keys()].join(', ') || 'none'})`,
        )
      }
      return { type: 'plugin', name: a.name, args: a.args || {} }
    }

    /** `wait` | `deny` | `{timeout: seconds}`; default wait, deny for repeating tool jobs. */
    function parseOnApproval(v: unknown, action: any, repeating: boolean): OnApproval {
      if (v == null || v === '') {
        return action.type === 'tool' && repeating ? 'deny' : 'wait'
      }
      if (v === 'wait' || v === 'deny') {
        return v
      }
      const s =
        typeof v === 'object'
          ? (v as { timeout?: unknown }).timeout
          : String(v).replace(/^timeout[ :=]?/, '')
      const sec = typeof s === 'number' ? s : parseDuration(String(s)) / 1000
      if (!(sec > 0)) {
        throw bad('on_approval must be wait, deny or timeout <duration>')
      }
      return { timeout: sec }
    }

    /** Check a tool job when it is created: the tool exists, its plugin is on, arguments fit. */
    async function checkTool(session: string, action: any): Promise<string[]> {
      const spec = (await k.tools.list()).find((t: any) => t.name === action.name)
      if (!spec) {
        throw bad(`no tool "${action.name}"`)
      }
      const warnings = []
      if ((await disabledIn(session)).has(spec.owner)) {
        warnings.push(`${spec.owner} is switched off in this chat: the job fails until it is on`)
      }
      const schema = (spec.parameters || {}) as {
        required?: string[]
        properties?: Record<string, unknown>
        additionalProperties?: boolean
      }
      for (const key of schema.required || []) {
        if (!(key in action.args)) {
          throw bad(`${action.name} needs argument "${key}"`)
        }
      }
      if (schema.additionalProperties === false) {
        for (const key of Object.keys(action.args)) {
          if (!(key in (schema.properties || {}))) {
            throw bad(`${action.name} has no argument "${key}"`)
          }
        }
      }
      if (spec.tier !== 'READ') {
        warnings.push(
          `${action.name} is ${spec.tier}: each run may need approval (on_approval decides)`,
        )
      }
      return warnings
    }

    /** Plugins switched off in a chat (agent-loop.plugins). */
    async function disabledIn(session: string) {
      return new Set((await k.log.latest(session, 'agent-loop.plugins'))?.payload?.disabled || [])
    }

    /**
     * Create and store a job.
     */
    async function create(req: any, who: { by: 'user' | 'agent'; depth?: number }) {
      const { job, warnings } = await build(req, who)
      state.jobs.push(job)
      save()
      await log(job.session, 'created', { ...summary(job), warnings })
      k.logger.info(`scheduler: job ${job.id} created in ${job.session} (${job.spec})`, {
        by: job.createdBy,
        action: job.action.type,
      })
      arm()
      return { job: summary(job), warnings }
    }

    // ---------------------------------------------------------------- the timer

    /** Set one timer for the earliest due job. */
    function arm() {
      if (timer) {
        clearTimeout(timer)
      }
      timer = null
      if (!started) {
        return
      }
      const next = state.jobs
        .filter((j: any) => !j.paused)
        .reduce((m: any, j: any) => Math.min(m, j.next), Infinity)
      if (next !== Infinity) {
        timer = setTimeout(tick, Math.min(Math.max(next - Date.now(), 0), MAX_TIMER))
        timer.unref?.()
      }
    }

    let ticking = false
    /** Run every job that is due, then re-arm. Late timers (sleep, downtime) land here too. */
    async function tick() {
      if (ticking) {
        return
      }
      ticking = true
      try {
        const now = Date.now()
        for (const j of state.jobs.filter((x: any) => !x.paused && x.next <= now)) {
          try {
            await step(j, now)
          } catch (e) {
            k.logger.error(`scheduler: job ${j.id} failed to run`, e)
            await log(j.session, 'failed', { id: j.id, run: j.runs, reason: (e as Error).message })
          }
        }
        save()
      } finally {
        ticking = false
        arm()
      }
    }

    /** Handle one due job. */
    async function step(j: Job, now: number) {
      if (!(await exists(j.session))) {
        // archived while this plugin was off, or deleted: keep it paused (restore resumes it)
        j.paused = 'unavailable'
        k.logger.warn(`scheduler: job ${j.id} paused: session ${j.session} is not live`)
        return
      }
      const d = decide(j as Job & { next: number }, now, { graceMs: cfg.graceSeconds * 1000 })
      const due = j.next
      if ((await disabledIn(j.session)).has(k.id)) {
        await log(j.session, 'skipped', {
          id: j.id,
          reason: 'scheduler is switched off in this chat',
          due,
        })
        return advance(j, d.next)
      }
      if (d.action === 'skip') {
        await log(j.session, 'skipped', {
          id: j.id,
          reason: 'missed: the harness was not running (or the computer slept)',
          missed: d.missed,
          due,
          late_ms: d.lateMs,
          policy: j.missed,
        })
        k.logger.info(`scheduler: job ${j.id} skipped ${d.missed} missed run(s)`, {
          late: fmtDuration(d.lateMs),
        })
        return advance(j, d.next)
      }
      // only prompt and wake jobs depend on the agent being idle; tool and plugin jobs run anyway
      const usesAgent = j.action.type === 'prompt' || j.action.type === 'wake'
      const busy = usesAgent && (await agent.running(j.session))
      if (busy && (j.action.type === 'wake' || j.ifBusy === 'skip')) {
        await log(j.session, 'skipped', { id: j.id, reason: 'the agent was busy', due })
        return advance(j, d.next)
      }
      j.runs++
      j.last = now
      // schedule the next run (or take a finished job off the list) before firing, so a slow or
      // failing action cannot make it fire twice; the removal is logged after the run
      const done = finished(j, d.next)
      if (done) {
        state.jobs = state.jobs.filter((x: any) => x !== j)
      } else {
        j.next = d.next
      }
      await fire(j, j.runs, {
        due,
        lateMs: d.lateMs,
        catchup: d.action === 'catchup',
        missed: d.missed,
      })
      if (done) {
        remove(j, done)
      }
    }

    /** Why a job is done after this run (`completed`, `expired`), or null if it runs again. */
    function finished(j: Job, next: number | null) {
      if (j.maxRuns != null && j.runs >= j.maxRuns) {
        return 'completed'
      }
      if (next == null) {
        return j.until != null && j.when.type !== 'once' ? 'expired' : 'completed'
      }
      return null
    }

    /** Move a job to its next run, or remove it when it is done. */
    function advance(j: Job, next: number | null) {
      const done = finished(j, next)
      if (done) {
        return remove(j, done)
      }
      j.next = next
    }

    // ---------------------------------------------------------------- running a job

    /** Jobs whose action is running now: id -> name (managed mode's busy report). */
    const firing = new Map<string, string>()

    /** Run a job's action now, remembered as running until it ends. */
    async function fire(j: Job, run: Run, info: Parameters<typeof fireNow>[2]) {
      firing.set(j.id, `${j.spec} (${j.action?.type ?? 'job'})`)
      try {
        return await fireNow(j, run, info)
      } finally {
        firing.delete(j.id)
      }
    }

    /**
     * Run a job's action now.
     */
    async function fireNow(
      j: Job,
      run: Run,
      info: {
        due: number | null
        lateMs?: number
        catchup?: boolean
        missed?: number
        manual?: boolean
      },
    ) {
      const base = {
        id: j.id,
        run,
        action: j.action.type,
        due: info.due,
        ...(info.catchup ? { catchup: true, late_ms: info.lateMs } : {}),
        ...((info.missed ?? 0) > 1 ? { missed: (info.missed ?? 0) - 1 } : {}),
        ...(info.manual ? { manual: true } : {}),
      }
      await log(j.session, 'fired', base)
      const a = j.action
      if (a.type === 'prompt') {
        const late = info.catchup
          ? `(Scheduled for ${fmtTime(info.due ?? Date.now(), j.tz)}; running ${fmtDuration(info.lateMs ?? 0)} late ` +
            `because the harness was not running.) `
          : ''
        const settings =
          a.tools === 'chat' ? undefined : await agent.settings(j.session, { tools: a.tools })
        await agent.inject(
          j.session,
          {
            source: 'scheduler',
            event: j.id,
            run_id: `${j.id}:${run}`,
            text: late + a.text,
            data: { job: j.id, run, due: info.due, depth: j.depth, tools: a.tools },
          },
          settings,
        )
      } else if (a.type === 'wake') {
        active.set(j.session, { job: j, run })
        await agent.wake(j.session, await agent.settings(j.session))
        watchRun(j.session)
      } else if (a.type === 'tool') {
        await runTool(j, run)
      } else {
        runPlugin(j, run)
      }
    }

    /** Dispatch a tool job through the kernel (logged, validated, policies, approvals). */
    async function runTool(j: Job, run: Run) {
      const a = j.action
      const id = `sched-${j.id}-${run}`
      const spec = (await k.tools.list()).find((t: any) => t.name === a.name)
      const off = spec && (await disabledIn(j.session)).has(spec.owner)
      const ctl = new AbortController()
      toolCalls.set(id, { job: j, run, ctl })
      const call = {
        id,
        name: a.name,
        args: a.args,
        ...(off ? { unavailable: `${spec.owner} is switched off in this chat` } : {}),
      }
      Promise.resolve(k.tools.dispatch(j.session, call, { actor: 'scheduler', signal: ctl.signal }))
        .then((r) => {
          // an abort was ours (on_approval) and is already logged with its reason
          if (!r.ok && !ctl.signal.aborted) {
            failed(j, run, String(r.content).slice(0, 500))
          }
        })
        .catch((e) => failed(j, run, e.message))
        .finally(() => {
          toolCalls.delete(id)
          clearTimeout(waiting.get(id))
          waiting.delete(id)
        })
    }

    /** Run a plugin action (inside the plugin that registered it). */
    function runPlugin(j: Job, run: Run) {
      const act = actions.get(j.action.name)
      if (!act) {
        return failed(
          j,
          run,
          `plugin action "${j.action.name}" is not registered (plugin not loaded?)`,
        )
      }
      Promise.resolve()
        .then(() => act.run(j.action.args, { session: j.session, job: j.id, run }))
        .catch((e) => failed(j, run, e.message))
    }

    /** Log a failed run. */
    function failed(j: Job, run: Run, reason: string) {
      log(j.session, 'failed', { id: j.id, run, reason }) // never rejects
      k.logger.warn(`scheduler: job ${j.id} run ${run} failed: ${reason}`)
    }

    // a scheduled prompt run is "ours" from its inject until the run finishes: approvals during it
    // follow the job's on_approval, and its tools mode is enforced by the policy below
    k.events.on('inject', async (ev: any) => {
      const p = ev.payload
      if (p?.source !== 'scheduler' || !(await agent.running(ev.session))) {
        return
      }
      const j: Partial<Job> & { id: string } = state.jobs.find((x) => x.id === p.data?.job) || {
        id: String(p.data?.job),
        onApproval: 'wait',
      }
      active.set(ev.session, {
        job: { ...j, action: { ...j.action, tools: p.data?.tools } } as Job,
        run: p.data?.run,
      })
      watchRun(ev.session)
    })
    /**
     * Forget a scheduled run once the agent is idle again. Polled: the ephemeral `run` event is not
     * available in a plugin host.
     */
    function watchRun(session: string) {
      const t = setInterval(async () => {
        if (!active.has(session)) {
          return clearInterval(t)
        }
        if (!(await Promise.resolve(agent.running(session)).catch(() => false))) {
          active.delete(session)
          clearInterval(t)
        }
      }, 1000)
      t.unref?.()
    }

    k.events.on('approval_request', async (ev: any) => {
      const callId = ev.payload?.call_id
      const tool = toolCalls.get(callId)
      const owner = tool || active.get(ev.session)
      if (!owner) {
        return
      }
      const { job, run } = owner
      /** Give up on this call: abort the tool job, or stop the scheduled run. */
      const giveUp = async (reason: string) => {
        if (tool) {
          tool.ctl?.abort(reason)
        } else {
          await agent.stop(ev.session)
        }
        failed(job, run, reason)
      }
      const what = `${ev.payload.tool} needs approval`
      if (job.onApproval === 'deny') {
        return giveUp(`${what}; nobody is asked for scheduled runs (on_approval: deny)`)
      }
      const timeoutS = typeof job.onApproval === 'object' ? job.onApproval.timeout : 0
      if (timeoutS) {
        const t = setTimeout(() => {
          waiting.delete(callId)
          giveUp(`${what}; no answer within ${fmtDuration(timeoutS * 1000)}`)
        }, timeoutS * 1000)
        t.unref?.()
        waiting.set(callId, t)
      }
      await notify?.send?.({
        level: 'warn',
        title: `Scheduled job ${job.id} is waiting for approval`,
        text: `${what} (run ${run}). Approve or deny it in the chat or the request dialog.`,
        session: ev.session,
      })
    })
    k.events.on('approval', (ev: any) => {
      const id = ev.payload?.call_id
      clearTimeout(waiting.get(id))
      waiting.delete(id)
    })

    // tools mode of scheduled prompt runs: a job can make the chat's mode stricter, never looser
    // (any policy "approve" wins over the approvals plugin's "allow"; a deny wins over both)
    k.policy.add({
      id: 'scheduler-tools-mode',
      /** ask / off for calls in a scheduled run; nothing otherwise. */
      check({ session, call, spec, actor }) {
        if (actor === 'scheduler' || spec?.name === 'schedule_create') {
          return undefined
        }
        const mode = active.get(session)?.job.action?.tools
        if (mode === 'off') {
          return { deny: `scheduled job runs with tools: off (${call.name})` }
        }
        if (mode === 'ask' && spec?.tier !== 'READ') {
          return { approve: `scheduled job runs with tools: ask` }
        }
        return undefined
      },
    })

    // ---------------------------------------------------------------- chats archived, restored, deleted

    k.lifecycle.on('session.archived', async (session: string) => {
      for (const j of state.jobs.filter((x: any) => x.session === session && !x.paused)) {
        j.paused = 'archived'
        await log(session, 'paused', { id: j.id, reason: 'chat archived' }) // before the log moves
        k.logger.info(`scheduler: job ${j.id} paused (session ${session} archived)`)
      }
      save()
      arm()
    })
    k.lifecycle.on('session.restored', async (session: string) => {
      const now = Date.now()
      for (const j of state.jobs.filter((x: any) => x.session === session && x.paused !== 'user')) {
        if (!j.paused) {
          continue
        }
        const was = j.paused
        j.paused = null
        if ((j.next ?? 0) > now) {
          await log(session, 'resumed', {
            id: j.id,
            reason: `chat restored (was ${was})`,
            skipped: 0,
          })
          continue
        }
        // runs that fell while the chat was archived are skipped: archiving was deliberate
        const next = nextAfter(j.when, now, j.until ?? undefined)
        if (next == null) {
          remove(j, 'expired while archived')
          continue
        }
        const skipped = Math.max(1, countRuns(j, now))
        await log(session, 'resumed', { id: j.id, reason: `chat restored (was ${was})`, skipped })
        j.next = next
      }
      save()
      arm()
    })
    /** Runs a job missed between its due time and now. */
    const countRuns = (j: any, now: any) => upcoming(j.when, j.next - 1, 10000, now).length
    k.lifecycle.on('session.deleted', (session: string) => {
      for (const j of state.jobs.filter((x: any) => x.session === session)) {
        remove(j, 'session deleted')
      }
      save()
      arm()
    })

    // ---------------------------------------------------------------- HTTP

    /** Send an error with its status (400 for bad requests). */
    const fail = (res: any, e: any) =>
      sendJson(res, e.status || 500, { error: { message: e.message } })
    /** A job by id or a 404. */
    const find = (id: string) => {
      const j = state.jobs.find((x: any) => x.id === id)
      if (!j) {
        throw Object.assign(new Error(`no job ${id}`), { status: 404 })
      }
      return j
    }

    k.http.route('GET', '/jobs', (req, res, { query: q }) => {
      // URLSearchParams in-process, a plain object in a plugin host
      const query: Record<string, string> =
        q instanceof URLSearchParams ? Object.fromEntries(q) : (q as Record<string, string>) || {}
      const jobs = state.jobs.filter((j: any) => !query.session || j.session === query.session)
      const removed = query.removed
        ? state.removed.filter((r: any) => !query.session || r.session === query.session)
        : undefined
      sendJson(res, 200, { jobs: jobs.map(summary), ...(removed ? { removed } : {}) })
    })
    k.http.route('POST', '/jobs', async (req, res, { json }) => {
      try {
        sendJson(res, 201, await create(await json(), { by: 'user' }))
      } catch (e) {
        fail(res, e)
      }
    })
    k.http.route('DELETE', '/jobs/:id', (req, res, { params }) => {
      try {
        const j = find(params.id)
        remove(j, 'cancelled', 'user')
        save()
        arm()
        sendJson(res, 200, { ok: true })
      } catch (e) {
        fail(res, e)
      }
    })
    k.http.route('POST', '/jobs/:id/run', async (req, res, { params }) => {
      try {
        const j = find(params.id)
        j.runs++
        j.last = Date.now()
        await fire(j, j.runs, { due: Date.now(), lateMs: 0, catchup: false, manual: true })
        if (j.maxRuns != null && j.runs >= j.maxRuns) {
          remove(j, 'completed', 'user')
        }
        save()
        arm()
        sendJson(res, 202, { ok: true, run: j.runs })
      } catch (e) {
        fail(res, e)
      }
    })
    k.http.route('POST', '/jobs/:id/pause', async (req, res, { params }) => {
      try {
        const j = find(params.id)
        j.paused = 'user'
        await log(j.session, 'paused', { id: j.id, reason: 'paused by the user' })
        save()
        arm()
        sendJson(res, 200, summary(j))
      } catch (e) {
        fail(res, e)
      }
    })
    k.http.route('POST', '/jobs/:id/resume', async (req, res, { params }) => {
      try {
        const j = find(params.id)
        if (j.paused !== 'user') {
          throw bad(j.paused ? `paused because: ${j.paused}` : 'not paused')
        }
        j.paused = null
        const now = Date.now()
        const skipped = (j.next ?? Infinity) <= now ? countRuns(j, now) : 0
        if (skipped) {
          const next = nextAfter(j.when, now, j.until ?? undefined)
          if (next == null) {
            remove(j, 'expired', 'user')
            save()
            return sendJson(res, 200, { removed: 'expired' })
          }
          j.next = next
        }
        await log(j.session, 'resumed', { id: j.id, reason: 'resumed by the user', skipped })
        save()
        arm()
        sendJson(res, 200, summary(j))
      } catch (e) {
        fail(res, e)
      }
    })

    // ---------------------------------------------------------------- agent tools

    /** How deep a chain of jobs is if `session` schedules one now (a scheduled run scheduling more). */
    const depthOf = (session: string) =>
      active.has(session) ? (active.get(session)?.job.depth || 0) + 1 : 0

    k.tools.register({
      name: 'schedule_create',
      description:
        'Schedule a prompt to yourself in this chat: once ("in 20m", "at 09:00", "at 2026-12-05 09:00") ' +
        'or repeating ("every 1h", "daily 09:00", "weekdays 09:00", "cron 0 9 * * 1-5"). Repeating jobs ' +
        'need max_runs or until. Or a tool call: action {type:"tool", name, args}. Use it instead of ' +
        'waiting or polling in a loop. The user always approves. Times are in ' +
        cfg.timezone +
        ' unless tz is given.',
      tier: 'APPROVE',
      parameters: {
        type: 'object',
        required: ['when'],
        properties: {
          when: { type: 'string', description: 'when to run, e.g. "in 20m" or "every 1h"' },
          prompt: { type: 'string', description: 'the message you get when it runs' },
          action: {
            type: 'object',
            description: 'instead of prompt: {type:"tool", name, args} or {type:"wake"}',
          },
          max_runs: { type: 'integer' },
          until: { type: 'string', description: 'ISO time or a duration like "8h"' },
          tools: {
            type: 'string',
            enum: TOOLS_MODES,
            description: 'tool use in the scheduled run',
          },
          if_busy: { type: 'string', enum: ['queue', 'skip'] },
          tz: { type: 'string' },
        },
      },
      /** Create a job in the calling chat. */
      async run(args: any, ctx: any) {
        const depth = depthOf(ctx.session)
        if (depth > cfg.maxChain) {
          return {
            content: `Refused: this run was started by a scheduled job ${depth - 1} levels deep (maxChain ${cfg.maxChain}).`,
            isError: true,
          }
        }
        try {
          const { job, warnings } = await create(
            { ...args, session: ctx.session },
            { by: 'agent', depth },
          )
          return {
            content:
              `Scheduled ${job.id}: ${job.schedule}, next ${job.upcoming.join(', ')}.` +
              (warnings.length ? ` Warnings: ${warnings.join('; ')}` : ''),
            data: job,
          }
        } catch (e) {
          return { content: `Not scheduled: ${(e as Error).message}`, isError: true }
        }
      },
    })
    k.tools.register({
      name: 'schedule_list',
      description: 'List the scheduled jobs of this chat.',
      tier: 'READ',
      parameters: { type: 'object', properties: {} },
      /** List this chat's jobs. */
      run(args: any, ctx: any) {
        const jobs = state.jobs.filter((j: any) => j.session === ctx.session).map(summary)
        return {
          content: jobs.length
            ? jobs
                .map(
                  (j: any) =>
                    `${j.id}: ${j.schedule}${j.paused ? ` (paused: ${j.paused})` : `, next ${j.next_text}`}, ` +
                    `${j.action.type}${j.action.text ? ` "${j.action.text.slice(0, 80)}"` : ''}${j.action.name ? ` ${j.action.name}` : ''}, runs ${j.runs}`,
                )
                .join('\n')
            : 'No scheduled jobs in this chat.',
          data: jobs,
        }
      },
    })
    k.tools.register({
      name: 'schedule_cancel',
      description: 'Cancel a scheduled job of this chat by id.',
      tier: 'ACT',
      parameters: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
      /** Cancel one of this chat's jobs. */
      run({ id }: { id: string }, ctx: ToolContext) {
        const j = state.jobs.find((x) => x.id === id && x.session === ctx.session)
        if (!j) {
          return { content: `No job ${id} in this chat.`, isError: true }
        }
        remove(j, 'cancelled', 'agent')
        save()
        arm()
        return `Cancelled ${id}.`
      },
    })
    // the approval card for schedule_create says when it would run
    k.policy.add({
      id: 'scheduler-preview',
      /** The approval reason for schedule_create: what it schedules and the next runs. */
      check({ call, spec }) {
        if (spec?.name !== 'schedule_create') {
          return undefined
        }
        try {
          const now = Date.now()
          const tz = String(call.args?.['tz'] || cfg.timezone)
          const w = parseWhen(call.args?.['when'], { now, tz })
          const next = upcoming(w, now - 1, 3).map((t) => fmtTime(t, tz))
          return { approve: `schedule ${describeWhen(w)}; next: ${next.join(', ')}` }
        } catch (e) {
          return { approve: `schedule (cannot read "${call.args?.when}": ${(e as Error).message})` }
        }
      },
    })

    // ---------------------------------------------------------------- service, UI, start

    k.services.provide('scheduler', {
      /**
       * Register an action jobs can run: `scheduler.action('myplugin.thing', {describe, run})`.
       * `run(args, {session, job, run})` runs in the registering plugin. Only the user can
       * schedule plugin actions; they run without the approval flow, so register only what is
       * safe to run unattended.
       */
      action(name: string, { describe = '', run }: SchedulerAction) {
        if (!/^[a-z][\w-]*\.[\w.-]+$/.test(name) || typeof run !== 'function') {
          throw new Error('scheduler.action(name "plugin.thing", {describe?, run(args, ctx)})')
        }
        if (actions.has(name)) {
          throw new Error(`scheduler action "${name}" is already registered`)
        }
        actions.set(name, { describe, run })
        return () => actions.delete(name)
      },
      /** Jobs running now (managed mode's busy report). */
      busy: () => [...firing.values()].map((n) => `job ${n} running`),
      /** Plugin actions that are registered: [{name, describe}]. */
      actions: () => [...actions].map(([name, a]) => ({ name, describe: a.describe })),
      /** Create a job as the user would (same checks) → Promise<{job, warnings}>. */
      create: (req: any) => create(req, { by: 'user' }),
      /** Jobs, optionally of one chat. */
      list: (session: string) =>
        state.jobs.filter((j: any) => !session || j.session === session).map(summary),
      /** Cancel a job. */
      cancel(id: string) {
        remove(find(id), 'cancelled', 'user')
        save()
        arm()
      },
    })
    k.http.route('GET', '/actions', (req, res) =>
      sendJson(res, 200, {
        actions: [...actions].map(([name, a]) => ({ name, describe: a.describe })),
      }),
    )

    k.assets('ui')
    for (const kind of ['created', 'fired', 'failed', 'skipped', 'removed', 'paused', 'resumed']) {
      k.contribute('ui.renderer', { kind: `scheduler.${kind}`, module: 'event.ts' })
    }
    k.contribute('ui.command', {
      name: 'schedule',
      args: '<when> [--max N] [--until T] [--tools ask|off] [--skip-busy] [--missed once|skip] <prompt>',
      help: 'run a prompt in this chat later or repeatedly',
      usage: USAGE.schedule,
      requiresArgs: true,
      module: 'cmd-schedule.ts',
    })
    k.contribute('ui.command', {
      name: 'schedules',
      args: '[all|removed]',
      help: "list this chat's scheduled jobs",
      usage: USAGE.schedules,
      module: 'cmd-schedules.ts',
    })
    k.contribute('ui.command', {
      name: 'unschedule',
      args: '<id|all>',
      help: 'cancel a scheduled job',
      usage: USAGE.unschedule,
      requiresArgs: true,
      module: 'cmd-unschedule.ts',
    })

    // first check after other plugins loaded (their actions, the agent): missed runs are handled here
    const boot = setTimeout(() => {
      started = true
      const due = state.jobs.filter((j: any) => !j.paused && j.next <= Date.now()).length
      k.logger.info(`scheduler: ${state.jobs.length} job(s), ${due} due at start-up`)
      tick()
    }, cfg.startupDelaySeconds * 1000)
    boot.unref?.()
    k.onStop(() => {
      clearTimeout(boot)
      if (timer) {
        clearTimeout(timer)
      }
      for (const t of waiting.values()) {
        clearTimeout(t)
      }
    })
  },
}
