/**
 * tasks plugin, pure part: the plan (tasks, conditions, dependencies), how a condition is judged,
 * which task is current, what the autopilot does next, and the texts the plugin writes itself
 * (the context block, the continue and retry messages, the reason a task failed). Nothing here
 * touches the kernel, so all of it is unit-tested.
 *
 * Every task has a `success` condition: a READ tool call, a path into its JSON result, a
 * comparison. The plugin evaluates it in code (`task_check`), so "done" is a measured fact the
 * agent cannot assert. A task that depends on another's outcome says so with `if`.
 *
 * Example:
 *   const t = { tool: 'trainer_metrics', args: { run_id: 'r1' }, path: 'final.qwk', op: '>=', value: 0.72 }
 *   judge(t, { final: { qwk: 0.74 } })   // { pass: true, value: 0.74 }
 */

export const STATUSES = [
  'pending',
  'running',
  'waiting',
  'done',
  'failed',
  'skipped',
  'blocked',
] as const
export type Status = (typeof STATUSES)[number]
export const OPS = ['>=', '<=', '>', '<', '==', '!=', 'exists'] as const
export type Op = (typeof OPS)[number]
export const WAIT_ON = ['run', 'sweep', 'sandbox', 'fetch', 'time', 'user'] as const

/** A success condition, decided by the plugin from a READ tool's result. */
export interface Condition {
  tool: string
  args: Record<string, unknown>
  /** into the tool's JSON result: `final.qwk`, `runs[0].loss`, `series["eval.qwk"][-1][1]` */
  path: string
  op: Op
  value?: unknown
}
export interface Verdict {
  pass: boolean
  /** the measured value (absent when the check could not be evaluated) */
  value?: unknown
  /** why it could not be evaluated */
  error?: string
  call_id?: string
  at: number
}
export interface Wait {
  on: (typeof WAIT_ON)[number]
  ref?: string
  /** ms since the epoch: when the plugin nudges once if nothing woke the chat */
  until?: number
}
export interface Task {
  id: string
  title: string
  status: Status
  success: Condition
  /** tasks that must be `done` first (earlier in the list) */
  after?: string[]
  /** run only when that task's verdict had this outcome; skipped otherwise */
  if?: { task: string; outcome: 'pass' | 'fail' }
  /** autopilot runs one attempt may use before it counts as a failure */
  maxRuns: number
  note?: string
  wait?: Wait
  verdict?: Verdict
  /** 1, or 2 after the one retry */
  attempt: number
  /** autopilot runs spent in this attempt */
  runs: number
  /** log seq the agent's work on this attempt starts after (the rewind point) */
  startSeq?: number
  /** a hard failure found by the plugin, retried or failed once the chat is idle */
  pendingFailure?: string
  /** why the task ended `failed` */
  reason?: string
  /** the `until` of a wait that was already nudged */
  nudged?: number
}
export interface Plan {
  status: 'draft' | 'approved'
  /** came with a mandate draft: approving the mandate approves it */
  seeded?: boolean
  /** the user stopped the autopilot (it can resume) */
  paused?: boolean
  /** the plan ended early: why */
  aborted?: string
  /** every task ended */
  finished?: string
  /** last log seq the autopilot looked at */
  seen?: number
  tasks: Task[]
  updated: number
}

export const LIMITS = { tasks: 50, title: 300, note: 1000, path: 200, maxRuns: 10, defaultRuns: 3 }
const TOOL_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const KEY = String.raw`(?:-?\d+|"[^"\\]{1,100}")`
const PATH_RE = new RegExp(
  String.raw`^(?:[A-Za-z_][\w-]*|\[${KEY}\])(?:\.[A-Za-z_][\w-]*|\[${KEY}\])*$`,
)
const ENDED = new Set<Status>(['done', 'failed', 'skipped'])

/** A new, empty draft plan. */
export const empty = (): Plan => ({ status: 'draft', tasks: [], updated: Date.now() })
/** Has the task reached a final status? */
export const ended = (t: Task) => ENDED.has(t.status)

/**
 * Validate a plan the user or the agent wrote and build its tasks (all `pending`). `tools` says
 * which tool names exist and whether each is READ: a condition may only use a READ tool.
 *
 * Example:
 *   buildTasks([{ title: 'train', success: { tool: 'm', args: {}, path: 'a', op: '>=', value: 1 } }],
 *     new Map([['m', 'READ']]))   // { tasks: [{ id: 't1', title: 'train', ... }] }
 */
export function buildTasks(
  input: unknown,
  tools: ReadonlyMap<string, string>,
): { tasks: Task[] } | { error: string } {
  if (!Array.isArray(input) || !input.length || input.length > LIMITS.tasks) {
    return { error: `tasks: a list of 1 to ${LIMITS.tasks}` }
  }
  const tasks: Task[] = []
  for (const [i, raw] of (input as any[]).entries()) {
    const at = `task ${i + 1}`
    const title = typeof raw?.title === 'string' ? raw.title.trim() : ''
    if (!title || title.length > LIMITS.title) {
      return { error: `${at}: title of 1 to ${LIMITS.title} characters` }
    }
    const c = raw.success
    if (!c || typeof c !== 'object') {
      return { error: `${at}: needs a success condition {tool, args, path, op, value}` }
    }
    if (!TOOL_RE.test(String(c.tool))) {
      return { error: `${at}: success.tool must be a tool name` }
    }
    const tier = tools.get(c.tool)
    if (!tier) {
      return { error: `${at}: success.tool "${c.tool}" is not a registered tool` }
    }
    if (tier !== 'READ') {
      return {
        error: `${at}: success.tool "${c.tool}" is not a READ tool; a condition may only read`,
      }
    }
    if (
      c.args !== undefined &&
      (typeof c.args !== 'object' || c.args === null || Array.isArray(c.args))
    ) {
      return { error: `${at}: success.args must be an object` }
    }
    if (typeof c.path !== 'string' || c.path.length > LIMITS.path || !PATH_RE.test(c.path)) {
      return { error: `${at}: success.path like "final.qwk" or "runs[0].loss"` }
    }
    if (!OPS.includes(c.op)) {
      return { error: `${at}: success.op is one of ${OPS.join(' ')}` }
    }
    if (c.op !== 'exists' && c.value === undefined) {
      return { error: `${at}: success.value is needed for ${c.op}` }
    }
    if (['>=', '<=', '>', '<'].includes(c.op) && typeof c.value !== 'number') {
      return { error: `${at}: success.value must be a number for ${c.op}` }
    }
    const ids = tasks.map((t) => t.id)
    const after = raw.after === undefined ? undefined : raw.after
    if (
      after !== undefined &&
      (!Array.isArray(after) || after.some((a: unknown) => !ids.includes(String(a))))
    ) {
      return { error: `${at}: after lists ids of earlier tasks (${ids.join(', ') || 'none yet'})` }
    }
    const cond = raw.if
    if (
      cond !== undefined &&
      (!ids.includes(String(cond?.task)) || !['pass', 'fail'].includes(cond?.outcome))
    ) {
      return { error: `${at}: if is {task: <earlier id>, outcome: "pass"|"fail"}` }
    }
    const maxRuns = raw.maxRuns === undefined ? LIMITS.defaultRuns : Number(raw.maxRuns)
    if (!Number.isInteger(maxRuns) || maxRuns < 1 || maxRuns > LIMITS.maxRuns) {
      return { error: `${at}: maxRuns is a whole number from 1 to ${LIMITS.maxRuns}` }
    }
    tasks.push({
      id: `t${i + 1}`,
      title,
      status: 'pending',
      success: {
        tool: c.tool,
        args: c.args ?? {},
        path: c.path,
        op: c.op,
        ...(c.op === 'exists' ? {} : { value: c.value }),
      },
      ...(after?.length ? { after: after.map(String) } : {}),
      ...(cond ? { if: { task: String(cond.task), outcome: cond.outcome } } : {}),
      maxRuns,
      attempt: 1,
      runs: 0,
    })
  }
  return { tasks }
}

/**
 * `a.b[0].c` into its keys and indexes. Also `[-1]` (from the end) and `["eval.qwk"]` (a key
 * with dots or other characters).
 *
 * Example:
 *   pathTokens('series["eval.qwk"][-1][1]')   // ['series', 'eval.qwk', -1, 1]
 */
export function pathTokens(path: string): Array<string | number> {
  return [...path.matchAll(/\["([^"\\]+)"\]|\[(-?\d+)\]|([^.[\]]+)/g)].map((m) =>
    m[1] !== undefined ? m[1] : m[2] !== undefined ? Number(m[2]) : m[3]!,
  )
}

/** The value at `path` of a parsed result; `undefined` when any step is missing. */
export function getPath(v: unknown, path: string): unknown {
  let cur: any = v
  for (const k of pathTokens(path)) {
    if (cur === null || typeof cur !== 'object') {
      return undefined
    }
    if (typeof k === 'number') {
      if (!Array.isArray(cur)) {
        return undefined
      }
      cur = cur[k < 0 ? cur.length + k : k]
    } else {
      if (Array.isArray(cur) || !Object.hasOwn(cur, k)) {
        return undefined
      }
      cur = cur[k]
    }
  }
  return cur
}

/** JSON with sorted keys, so two equal objects compare equal as text. */
const canon = (v: unknown): string =>
  JSON.stringify(v, (_k, x) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort())
      : x,
  )

/**
 * Judge a condition against a tool's parsed result. A missing path or a value of the wrong type is
 * `error`, not a failed verdict: the check could not be evaluated (a hard failure, retried once).
 */
export function judge(
  c: Condition,
  result: unknown,
): { pass: boolean; value?: unknown; error?: string } {
  const value = getPath(result, c.path)
  if (c.op === 'exists') {
    return {
      pass: value !== undefined && value !== null,
      ...(value !== undefined ? { value } : {}),
    }
  }
  if (value === undefined) {
    return { pass: false, error: `path ${c.path} is missing in the result of ${c.tool}` }
  }
  if (c.op === '==' || c.op === '!=') {
    const same = canon(value) === canon(c.value)
    return { pass: c.op === '==' ? same : !same, value }
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return {
      pass: false,
      value,
      error: `${c.path} is ${JSON.stringify(value)?.slice(0, 40)}, not a number`,
    }
  }
  const n = c.value as number
  const pass =
    c.op === '>=' ? value >= n : c.op === '<=' ? value <= n : c.op === '>' ? value > n : value < n
  return { pass, value }
}

/** A condition in words. */
export function say(c: Condition): string {
  const a = Object.keys(c.args).length ? ` ${JSON.stringify(c.args)}` : ''
  return `${c.tool}${a} → ${c.path} ${c.op}${c.op === 'exists' ? '' : ' ' + JSON.stringify(c.value)}`
}

/** Is this failure expected by a task that runs `if` it fails? (then it is an outcome, not an abort). */
export const handled = (p: Plan, t: Task) =>
  p.tasks.some((x) => x.if?.task === t.id && x.if.outcome === 'fail')

/**
 * Skip what can no longer run: a task whose `after` task failed or was skipped, or whose `if`
 * did not come out as it wants. Repeats until nothing changes. Changes the plan in place.
 */
export function settle(p: Plan): string[] {
  const out: string[] = []
  for (let again = true; again;) {
    again = false
    for (const t of p.tasks) {
      if (t.status !== 'pending') {
        continue
      }
      let why = ''
      for (const a of t.after ?? []) {
        const x = p.tasks.find((y) => y.id === a)
        if (x && (x.status === 'failed' || x.status === 'skipped')) {
          why = `skipped: ${a} ${x.status}`
        }
      }
      if (!why && t.if) {
        const x = p.tasks.find((y) => y.id === t.if!.task)
        if (x && ended(x)) {
          const outcome = x.status === 'done' ? 'pass' : x.status === 'failed' ? 'fail' : 'none'
          if (outcome !== t.if.outcome) {
            why = `skipped: ${x.id} ${outcome === 'none' ? 'was skipped' : outcome === 'pass' ? 'passed' : 'failed'}`
          }
        }
      }
      if (why) {
        t.status = 'skipped'
        t.note = why
        out.push(`${t.id} ${why}`)
        again = true
      }
    }
  }
  return out
}

/** Can a pending task start? (`after` done, `if` decided as it wants). */
export function ready(p: Plan, t: Task): boolean {
  if (t.status !== 'pending') {
    return false
  }
  for (const a of t.after ?? []) {
    if (p.tasks.find((x) => x.id === a)?.status !== 'done') {
      return false
    }
  }
  if (t.if) {
    const x = p.tasks.find((y) => y.id === t.if!.task)
    if (!x || !ended(x)) {
      return false
    }
  }
  return true
}

/** The task to work on: the first not ended, in list order (dependencies point backwards). */
export function current(p: Plan): Task | undefined {
  return p.tasks.find((t) => !ended(t))
}

export type Decision =
  | { act: 'off'; why?: string }
  | { act: 'continue'; task: Task }
  | { act: 'wait'; task: Task }
  | { act: 'stop'; why: string }
  | { act: 'abort'; why: string }
  | { act: 'hard'; task: Task; reason: string }
  | { act: 'done' }

/**
 * What the autopilot does now that the chat is idle. `left` is the autopilot runs left in the
 * mandate (null: no autopilot granted).
 */
export function decide(p: Plan, left: number | null): Decision {
  if (p.status !== 'approved') {
    return { act: 'off', why: 'the plan is not approved' }
  }
  if (p.aborted || p.finished) {
    return { act: 'off', why: (p.aborted ?? p.finished) as string }
  }
  const bad = p.tasks.find((t) => t.status === 'failed' && !handled(p, t))
  if (bad) {
    return { act: 'abort', why: `${bad.id} failed: ${bad.reason ?? bad.note ?? 'no reason given'}` }
  }
  const t = current(p)
  if (!t) {
    return { act: 'done' }
  }
  if (t.pendingFailure) {
    return { act: 'hard', task: t, reason: t.pendingFailure }
  }
  if (t.status === 'blocked') {
    return { act: 'stop', why: `${t.id} needs you: ${t.note ?? 'blocked'}` }
  }
  if (t.status === 'waiting') {
    return { act: 'wait', task: t }
  }
  if (p.paused) {
    return { act: 'off', why: 'paused by the user' }
  }
  if (left === null) {
    return { act: 'off', why: 'no autopilot in the mandate' }
  }
  if (left <= 0) {
    return { act: 'stop', why: "the mandate's autopilot runs are used up" }
  }
  if (t.runs >= t.maxRuns) {
    return { act: 'hard', task: t, reason: `no verdict after ${t.runs} runs` }
  }
  return { act: 'continue', task: t }
}

/** Text on one line, cut to `n` characters. */
const oneLine = (s: unknown, n = 160) =>
  String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, n)

/** Which hard failure a wake is: `run_exit` failures, sandbox commands that ended badly. */
export function failedWake(p: {
  source?: string
  event?: string
  text?: string
  data?: any
}): string | null {
  const d = p.data ?? {}
  const st = String(d.status ?? '')
  const bad =
    ['failure', 'failed', 'error', 'timeout', 'timed_out', 'lost'].includes(st) ||
    (d.exit_code !== undefined && d.exit_code !== 0) ||
    d.timed_out === true
  if (!bad) {
    return null
  }
  // the first sentence of the wake text the plugin that woke us wrote (not the agent's words)
  const first = oneLine(String(p.text ?? '').split(/(?<=\.)\s/)[0], 140)
  return first || oneLine(`${p.source ?? 'a wake'} ${p.event ?? ''} ${st}`)
}

/** The condition and state of the tasks a task depends on, for the continue message. */
function depLines(p: Plan, t: Task): string[] {
  const ids = [...(t.after ?? []), ...(t.if ? [t.if.task] : [])]
  return [...new Set(ids)].flatMap((id) => {
    const x = p.tasks.find((y) => y.id === id)
    if (!x) {
      return []
    }
    const v = x.verdict
    return [
      `- ${x.id} "${x.title}": ${x.status}` +
        (v ? `, measured ${v.error ? `nothing (${v.error})` : JSON.stringify(v.value)}` : '') +
        (x.note ? ` — ${oneLine(x.note, 120)}` : ''),
    ]
  })
}

/** The message that starts an autopilot run on `t` (written by the plugin, not by the agent). */
export function continueText(p: Plan, t: Task, n: number, total: number): string {
  const deps = depLines(p, t)
  return [
    `[tasks] Autopilot run ${n} of ${total}. This run is for ${t.id} only: "${t.title}"` +
      ` (attempt ${t.attempt} of 2, run ${t.runs} of ${t.maxRuns}).`,
    `Success condition (judged by task_check, not by you): ${say(t.success)}.`,
    ...(deps.length ? ['What it depends on:', ...deps] : []),
    ...(t.note ? [`Your last note on it: ${oneLine(t.note, 200)}`] : []),
    'Do the next step toward it. Do not work on other tasks. If something you started will wake you, ' +
      'mark the task waiting (task_update with wait.on and ref) and end your reply. When the work is ' +
      'finished call task_check; you cannot mark a task done yourself. If you need the user, mark it ' +
      'blocked with your question.',
  ].join('\n')
}

/** The note that stands in the model's context for a task's hidden first attempt. */
export function retryNote(t: Task, reason: string, effects: string[], rewound: boolean): string {
  return [
    `[tasks] ${t.id} "${t.title}": attempt 1 failed — ${oneLine(reason, 200)}.`,
    rewound
      ? 'Your work on that attempt was removed from this conversation so you can look at the task fresh; do not repeat what failed.'
      : 'Your earlier work on it is still above; do not repeat what failed.',
    ...(effects.length
      ? ['It left behind (still there, state may have changed):', ...effects]
      : []),
  ].join('\n')
}

/** The message that starts the one retry. */
export function retryText(p: Plan, t: Task, n: number, total: number, reason: string): string {
  return (
    `[tasks] Retry of ${t.id} "${t.title}" (attempt 2 of 2, autopilot run ${n} of ${total}). ` +
    `The first attempt failed: ${oneLine(reason, 200)}. A second failure ends the plan.\n` +
    `Success condition (judged by task_check): ${say(t.success)}.\n` +
    (depLines(p, t).length ? `What it depends on:\n${depLines(p, t).join('\n')}\n` : '') +
    'Take a different approach if the reason points to one. When finished call task_check.'
  )
}

/**
 * The non-READ tool calls in a range of log events, one line each (name, arguments, outcome): what
 * a failed attempt left behind. Written from the log, so the agent's own account is not in it.
 */
export function sideEffects(
  events: ReadonlyArray<{ kind: string; seq: number; payload?: any }>,
  from: number,
  upto: number,
): string[] {
  const results = new Map<string, any>()
  for (const e of events) {
    if (e.kind === 'tool_result' && e.seq > from && e.seq <= upto) {
      results.set(e.payload?.call_id, e.payload)
    }
  }
  const lines: string[] = []
  for (const e of events) {
    if (e.kind !== 'tool_call' || e.seq <= from || e.seq > upto || e.payload?.tier === 'READ') {
      continue
    }
    const r = results.get(e.payload.call_id)
    const args = oneLine(JSON.stringify(e.payload.args ?? {}), 90)
    lines.push(
      `- ${e.payload.name}(${args}) → ${r ? (r.ok ? 'ok' : 'failed') : 'no result'}` +
        (r?.ok && r.content ? `: ${oneLine(r.content, 80)}` : ''),
    )
  }
  return lines.slice(0, 12)
}

/** The context block: the plan as the model should see it every turn. */
export function render(
  p: Plan,
  ap: { runs: number; used: number; maxSteps: number } | null,
): string {
  const cur = current(p)
  /** One task as the context block shows it. */
  const line = (t: Task) => {
    const dep =
      (t.after?.length ? ` after ${t.after.join(',')}` : '') +
      (t.if ? ` if ${t.if.task}=${t.if.outcome}` : '')
    const v = t.verdict
    const w = t.wait ? ` ${t.wait.on}${t.wait.ref ? ' ' + t.wait.ref : ''}` : ''
    return (
      `- ${t.id} [${t.status}${w}] ${t.title}${dep}\n` +
      `    success: ${say(t.success)}` +
      (t.status === 'running' || t.status === 'waiting' || t.attempt > 1
        ? ` (attempt ${t.attempt}/2, runs ${t.runs}/${t.maxRuns})`
        : '') +
      (v
        ? `\n    verdict: ${v.error ? 'could not evaluate: ' + v.error : (v.pass ? 'pass' : 'fail') + ', measured ' + JSON.stringify(v.value)}`
        : '') +
      (t.note ? `\n    note: ${oneLine(t.note, 200)}` : '')
    )
  }
  return [
    '## Task plan',
    `Plan ${p.status}${p.aborted ? `, ended: ${p.aborted}` : ''}. ` +
      (ap
        ? `Autopilot: ${p.paused ? 'paused' : 'on'}, ${Math.max(0, ap.runs - ap.used)} of ${ap.runs} runs left (each at most ${ap.maxSteps} steps).`
        : 'Autopilot: off.') +
      ` Current task: ${cur ? cur.id : 'none'}.`,
    ...p.tasks.map(line),
    'Work only on the current task. task_update marks it running when you start, waiting (wait.on and ref: ' +
      'run_id, sweep_id, sandbox_id or fetch_id) when something you started will wake you (then end your ' +
      'reply), failed or blocked (with the reason or your question). It is done only when task_check judges ' +
      'its success condition true. You cannot change the plan once the user approved it, and the plan ' +
      'grants no permissions: calls still ask unless a mandate covers them.',
  ].join('\n')
}
