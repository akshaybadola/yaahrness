/**
 * tasks plugin: the plan and its conditions (pure), then the plugin on a real kernel with a
 * scripted model: dependency order, `if` on a verdict, a condition on a READ tool, refused non-READ
 * conditions, persistence, the context block, autopilot gated by the mandate and counted from the
 * log, per-task budgets, the one retry (with a rewind) after a hard failure, no retry after a
 * failed verdict, wakes, and a plan seeded with a mandate draft.
 *
 * Example:
 *   REPO=$PWD node --test tests/tasks.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { boot, newSession, events, until } from './helpers.mjs'
import {
  buildTasks,
  judge,
  getPath,
  settle,
  ready,
  current,
  decide,
  render,
  sideEffects,
  failedWake,
  empty,
} from '../plugins/tasks/plan.ts'

/** A success condition on the READ tool `metric`. */
const cond = (value = 0.72, extra = {}) => ({
  tool: 'metric',
  args: {},
  path: 'final.qwk',
  op: '>=',
  value,
  ...extra,
})
/** The tool tiers the validator knows. */
const TIERS = new Map([
  ['metric', 'READ'],
  ['danger', 'APPROVE'],
])
/** A built plan from task drafts. */
const plan = (drafts, status = 'approved') => {
  const b = buildTasks(drafts, TIERS)
  assert.ok(!b.error, b.error)
  return { ...empty(), status, tasks: b.tasks }
}

// ------------------------------------------------------------------------- pure logic

test('buildTasks: validates conditions, dependencies and budgets; non-READ tools are refused', () => {
  const ok = buildTasks([{ title: 'a', success: cond() }], TIERS)
  assert.equal(ok.tasks[0].id, 't1')
  assert.equal(ok.tasks[0].maxRuns, 3)
  assert.equal(ok.tasks[0].status, 'pending')
  const bad = (draft, re) => assert.match(buildTasks([draft], TIERS).error, re)
  bad({ title: 'a', success: { ...cond(), tool: 'danger' } }, /not a READ tool/)
  bad({ title: 'a', success: { ...cond(), tool: 'nope' } }, /not a registered tool/)
  bad({ title: 'a' }, /needs a success condition/)
  bad({ title: '', success: cond() }, /title/)
  bad({ title: 'a', success: { ...cond(), path: 'a..b' } }, /path/)
  bad({ title: 'a', success: { ...cond(), path: 'a[""]' } }, /path/)
  bad({ title: 'a', success: { ...cond(), path: 'a[-]' } }, /path/)
  assert.ok(
    !buildTasks([{ title: 'a', success: cond(1, { path: 'series["eval.qwk"][-1][1]' }) }], TIERS)
      .error,
  )
  bad({ title: 'a', success: { ...cond(), op: '~' } }, /op/)
  bad({ title: 'a', success: { ...cond(), value: 'x' } }, /number/)
  bad({ title: 'a', success: cond(), after: ['t9'] }, /after/)
  bad({ title: 'a', success: cond(), if: { task: 't1', outcome: 'pass' } }, /if is/)
  bad({ title: 'a', success: cond(), maxRuns: 0 }, /maxRuns/)
  assert.match(buildTasks([], TIERS).error, /1 to 50/)
  const two = buildTasks(
    [
      { title: 'a', success: cond() },
      { title: 'b', success: cond(), after: ['t1'], if: { task: 't1', outcome: 'fail' } },
    ],
    TIERS,
  )
  assert.deepEqual(two.tasks[1].after, ['t1'])
})

test('judge: ops, paths, and what cannot be evaluated is an error, not a verdict', () => {
  const r = { final: { qwk: 0.74 }, runs: [{ loss: 1.5 }], name: 'x' }
  assert.equal(getPath(r, 'runs[0].loss'), 1.5)
  assert.equal(getPath(r, 'final.nope'), undefined)
  assert.deepEqual(judge(cond(0.72), r), { pass: true, value: 0.74 })
  assert.equal(judge(cond(0.8), r).pass, false)
  assert.equal(judge({ ...cond(2, { path: 'runs[0].loss' }), op: '<=' }, r).pass, true)
  assert.equal(judge({ ...cond(1.5, { path: 'runs[0].loss' }), op: '==' }, r).pass, true)
  assert.equal(judge({ ...cond(1.5, { path: 'runs[0].loss' }), op: '!=' }, r).pass, false)
  assert.equal(judge({ ...cond(0, { path: 'name' }), op: 'exists' }, r).pass, true)
  assert.equal(judge({ ...cond(0, { path: 'zip' }), op: 'exists' }, r).pass, false)
  assert.match(judge(cond(), { final: {} }).error, /missing/)
  assert.match(judge(cond(1, { path: 'name' }), r).error, /not a number/)
  // a metric series from trainer_metrics: the last point of a key with a dot in it
  const m = {
    run_id: 'r1',
    series: {
      'eval.qwk': [
        [0, 0.5],
        [1, 0.74],
      ],
      loss: [],
    },
  }
  const q = { ...cond(0.72), path: 'series["eval.qwk"][-1][1]' }
  assert.deepEqual(judge(q, m), { pass: true, value: 0.74 })
  assert.equal(judge({ ...q, value: 0.8 }, m).pass, false)
  assert.match(judge({ ...q, path: 'series["nope"][-1][1]' }, m).error, /missing/)
  assert.match(judge({ ...q, path: 'series.loss[-1][1]' }, m).error, /missing/, 'empty series')
  assert.equal(getPath(m, 'series["eval.qwk"][-2][0]'), 0)
  assert.equal(getPath(m, 'series.__proto__'), undefined, 'own keys only')
  assert.equal(getPath([1, 2], '[0]'), 1)
  assert.equal(getPath({ a: 1 }, 'a[0]'), undefined, 'an index only into an array')
})

test('order: a task is ready only after its dependencies; if on a verdict skips or releases', () => {
  const p = plan([
    { title: 'train', success: cond() },
    {
      title: 'retry smaller lr',
      success: cond(),
      after: ['t1'],
      if: { task: 't1', outcome: 'fail' },
    },
    { title: 'fetch', success: cond(), after: ['t1'], if: { task: 't1', outcome: 'pass' } },
  ])
  assert.deepEqual(
    p.tasks.map((t) => ready(p, t)),
    [true, false, false],
  )
  // t1 passes: the retry branch is skipped, the fetch is released
  p.tasks[0].status = 'done'
  const skipped = settle(p)
  assert.equal(p.tasks[1].status, 'skipped')
  assert.match(skipped[0], /t2 skipped: t1 passed/)
  assert.equal(ready(p, p.tasks[2]), true)
  assert.equal(current(p).id, 't3')
  // t1 fails instead: `after` t1 would normally skip dependents, but `if: fail` tasks are the handlers
  const q = plan([
    { title: 'train', success: cond() },
    { title: 'retry', success: cond(), if: { task: 't1', outcome: 'fail' } },
    { title: 'fetch', success: cond(), if: { task: 't1', outcome: 'pass' } },
  ])
  q.tasks[0].status = 'failed'
  settle(q)
  assert.deepEqual(
    q.tasks.map((t) => t.status),
    ['failed', 'pending', 'skipped'],
  )
  assert.equal(
    decide(q, 3).act,
    'continue',
    'a failure another task handles is an outcome, not an abort',
  )
  assert.equal(decide(plan([{ title: 'a', success: cond() }]).tasks[0] && q, 3).task.id, 't2')
})

test('decide: abort on an unhandled failure, stop when blocked or out of runs, off without a grant', () => {
  const p = plan([{ title: 'a', success: cond() }])
  assert.equal(decide(p, null).act, 'off')
  assert.equal(decide(p, 0).act, 'stop')
  assert.equal(decide(p, 2).act, 'continue')
  assert.equal(decide({ ...p, status: 'draft' }, 2).act, 'off')
  assert.equal(decide({ ...p, paused: true }, 2).act, 'off')
  p.tasks[0].status = 'waiting'
  assert.equal(decide(p, 0).act, 'wait', 'waiting costs no runs')
  p.tasks[0].status = 'blocked'
  assert.equal(decide(p, 2).act, 'stop')
  p.tasks[0].status = 'running'
  p.tasks[0].runs = 3
  assert.equal(decide(p, 2).act, 'hard', 'the per-task budget is spent with no verdict')
  p.tasks[0].pendingFailure = 'oom'
  assert.equal(decide(p, 2).reason, 'oom')
  p.tasks[0].status = 'failed'
  assert.equal(decide(p, 2).act, 'abort')
  p.tasks[0].status = 'done'
  assert.equal(decide(p, 2).act, 'done')
})

test('render: the block shows status, condition, verdict and the autopilot left', () => {
  const p = plan([{ title: 'train', success: cond() }])
  p.tasks[0].status = 'running'
  p.tasks[0].verdict = { pass: false, value: 0.5, at: 1 }
  const text = render(p, { runs: 5, used: 2, maxSteps: 15 })
  assert.match(text, /## Task plan/)
  assert.match(text, /t1 \[running\] train/)
  assert.match(text, /metric → final\.qwk >= 0\.72/)
  assert.match(text, /measured 0\.5/)
  assert.match(text, /3 of 5 runs left/)
  assert.match(render(p, null), /Autopilot: off/)
})

test('sideEffects lists the non-READ calls of a range from the log; failedWake reads a wake', () => {
  const ev = (seq, kind, payload) => ({ seq, kind, payload })
  const l = [
    ev(1, 'tool_call', { call_id: 'a', name: 'trainer_train', tier: 'ACT', args: { x: 1 } }),
    ev(2, 'tool_result', { call_id: 'a', ok: true, content: 'run r1 started' }),
    ev(3, 'tool_call', { call_id: 'b', name: 'look', tier: 'READ', args: {} }),
    ev(4, 'tool_call', { call_id: 'c', name: 'trainer_kill', tier: 'ACT', args: {} }),
  ]
  const lines = sideEffects(l, 0, 4)
  assert.equal(lines.length, 2)
  assert.match(lines[0], /trainer_train.*ok: run r1 started/)
  assert.match(lines[1], /no result/)
  assert.equal(failedWake({ data: { status: 'success' }, text: 'ok.' }), null)
  assert.match(
    failedWake({ data: { status: 'failure' }, text: 'Run r1 exited with OOM. More.' }),
    /OOM/,
  )
  assert.ok(failedWake({ data: { exit_code: 137 }, source: 'trainer', event: 'x' }))
})

// ------------------------------------------------------------------------- on a kernel

const P = ['fake-llm', 'agent-loop', 'approvals', 'mandates', 'tasks']
/** A kernel with the READ tool `metric` (its value is `b.qwk`) and an APPROVE tool `danger`. */
async function setup(extra = {}) {
  const b = await boot({
    plugins: P,
    config: { plugins: { config: { tasks: { settleSeconds: 0.05, overdueCheckSeconds: 3600 } } } },
    ...extra,
  })
  b.qwk = 0.5
  b.kernel.tools.register(
    {
      name: 'metric',
      description: 'd',
      tier: 'READ',
      run: () => ({ content: JSON.stringify({ final: { qwk: b.qwk } }) }),
    },
    'test',
  )
  b.kernel.tools.register(
    { name: 'danger', description: 'd', tier: 'APPROVE', run: () => 'ran' },
    'test',
  )
  return b
}
/** A scripted model reply calling one tool. */
const tcs = (id, name, args = {}) => ({
  toolCalls: [{ id, name, arguments: JSON.stringify(args) }],
})
/** Dispatch a tool call. */
const call = (b, s, name, args = {}) =>
  b.kernel.tools.dispatch(s, { id: 'c' + Math.random().toString(36).slice(2, 8), name, args })
/** POST a user message. */
const send = (b, s, text) =>
  b.api('POST', `/agent-loop/sessions/${s}/message`, { text, settings: { tools: 'auto' } })
/** Wait until the chat's run is over. */
const idle = (b, s) =>
  until(
    async () => !(await b.api('GET', `/agent-loop/sessions/${s}/status`)).json.running,
    5000,
    'idle',
  )
/** The chat's plan as the plugin shows it. */
const view = async (b, s) => (await b.api('GET', `/tasks/${s}`)).json
/** Seed a plan the way the mandate draft card does (no log writes: the window stays open). */
const seed = (b, s, tasks) => b.api('PUT', `/tasks/${s}/plan`, { tasks, seed: true })
/** Propose and approve a mandate with an autopilot grant (null: none). */
async function mandate(b, s, autopilot) {
  const m = await b.kernel.mandates.propose(s, {
    title: 'sweep',
    expires: Date.now() / 1000 + 3600,
    rules: [
      {
        tool: 'danger',
        maxCalls: 3,
        envelope: { args: { properties: { text: { const: 'hi' } }, required: ['text'] } },
      },
    ],
    ...(autopilot ? { autopilot } : {}),
  })
  return b.kernel.mandates.approve(m.id)
}
/** Injects the plugin started. */
const mine = (b, s) => events(b, s, 'inject').filter((e) => e.payload.source === 'tasks')

test('a condition tool must be READ: task_plan refuses others; a draft is stored but not in force', async () => {
  const b = await setup()
  try {
    const s = newSession(b)
    const r = await call(b, s, 'task_plan', {
      tasks: [{ title: 'x', success: { ...cond(), tool: 'danger' } }],
    })
    assert.equal(r.ok, false)
    assert.match(r.content, /not a READ tool/)
    const ok = await call(b, s, 'task_plan', { tasks: [{ title: 'train', success: cond() }] })
    assert.equal(ok.ok, true, ok.content)
    assert.equal((await view(b, s)).plan.status, 'draft')
    // a draft grants nothing: update refuses
    const u = await call(b, s, 'task_update', { id: 't1', status: 'running' })
    assert.equal(u.ok, false)
    assert.match(u.content, /no approved/)
  } finally {
    await b.close()
  }
})

test('task_check: a pass makes the task done; done cannot be set by the agent; a fail ends it', async () => {
  const b = await setup()
  try {
    const s = newSession(b)
    await call(b, s, 'task_plan', {
      tasks: [
        { title: 'train', success: cond() },
        { title: 'retry', success: cond(), if: { task: 't1', outcome: 'fail' } },
        { title: 'fetch', success: cond(), if: { task: 't1', outcome: 'pass' } },
      ],
    })
    assert.equal((await b.api('POST', `/tasks/${s}/approve`, {})).status, 200)
    // `done` is not a status the agent can set
    const bad = await call(b, s, 'task_update', { id: 't1', status: 'done' })
    assert.equal(bad.ok, false)
    assert.equal((await call(b, s, 'task_update', { id: 't2', status: 'running' })).ok, false)
    assert.equal((await call(b, s, 'task_update', { id: 't1', status: 'running' })).ok, true)
    // the plan is frozen once approved
    const again = await call(b, s, 'task_plan', { tasks: [{ title: 'x', success: cond() }] })
    assert.equal(again.ok, false)
    assert.match(again.content, /already approved/)
    // below the target: a fail verdict, measured value recorded, t2 (if fail) released, t3 skipped
    b.qwk = 0.6
    const c = await call(b, s, 'task_check', { id: 't1' })
    assert.match(c.content, /FAIL, measured 0\.6/)
    const v = (await view(b, s)).plan
    assert.deepEqual(
      v.tasks.map((t) => t.status),
      ['failed', 'pending', 'skipped'],
    )
    assert.equal(v.tasks[0].verdict.value, 0.6)
    assert.equal(v.tasks[0].verdict.pass, false)
    // t2 passes at 0.8
    await call(b, s, 'task_update', { id: 't2', status: 'running' })
    b.qwk = 0.8
    assert.match((await call(b, s, 'task_check', { id: 't2' })).content, /PASS/)
    assert.equal((await view(b, s)).plan.tasks[1].status, 'done')
    assert.ok(events(b, s, 'tasks.event').some((e) => e.payload.verdict?.value === 0.8))
  } finally {
    await b.close()
  }
})

test('task_check: a tool error or a missing path is a hard failure, not a verdict', async () => {
  const b = await setup()
  try {
    const s = newSession(b)
    await call(b, s, 'task_plan', {
      tasks: [{ title: 'x', success: { ...cond(), path: 'final.nope' } }],
    })
    await b.api('POST', `/tasks/${s}/approve`, {})
    await call(b, s, 'task_update', { id: 't1', status: 'running' })
    const c = await call(b, s, 'task_check', { id: 't1' })
    assert.equal(c.ok, false)
    assert.match(c.content, /Could not evaluate/)
    const t = (await view(b, s)).plan.tasks[0]
    assert.equal(t.status, 'running')
    assert.match(t.pendingFailure, /check failed.*missing/)
    assert.equal(t.verdict.pass, false)
  } finally {
    await b.close()
  }
})

test('the plan is in every request (context block) and survives; the tools are READ', async () => {
  const b = await setup()
  try {
    const s = newSession(b)
    await call(b, s, 'task_plan', { tasks: [{ title: 'train lr 3e-5', success: cond() }] })
    globalThis.__llm.script.push({ content: 'ok' })
    await send(b, s, 'hello')
    await idle(b, s)
    const req = JSON.stringify(globalThis.__llm.requests.at(-1))
    assert.match(req, /## Task plan/)
    assert.match(req, /train lr 3e-5/)
    const tools = b.kernel.tools.list().filter((t) => t.name.startsWith('task_'))
    assert.deepEqual(
      tools.map((t) => t.tier),
      ['READ', 'READ', 'READ', 'READ'],
    )
  } finally {
    await b.close()
  }
})

test('persistence: the plan survives a restart of the kernel', async () => {
  const b = await setup()
  const s = newSession(b)
  await call(b, s, 'task_plan', { tasks: [{ title: 'train', success: cond() }] })
  await b.api('POST', `/tasks/${s}/approve`, {})
  await call(b, s, 'task_update', { id: 't1', status: 'running', note: 'going' })
  const home = b.home
  await b.close()
  const b2 = await setup({ home })
  try {
    const v = (await view(b2, s)).plan
    assert.equal(v.status, 'approved')
    assert.equal(v.tasks[0].status, 'running')
    assert.equal(v.tasks[0].note, 'going')
  } finally {
    await b2.close()
  }
})

test('autopilot is off without a mandate grant: nothing is started', async () => {
  const b = await setup()
  try {
    const s = newSession(b)
    await seed(b, s, [{ title: 'train', success: cond() }])
    await mandate(b, s, null)
    assert.equal((await view(b, s)).plan.status, 'approved', 'approved with its mandate')
    assert.equal((await view(b, s)).decision.act, 'off')
    globalThis.__llm.script.push({ content: 'hi' })
    await send(b, s, 'go')
    await idle(b, s)
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(mine(b, s).length, 0)
  } finally {
    await b.close()
  }
})

test('autopilot: continues the task, counts its runs from the log, caps tools, ends when done', async () => {
  const b = await setup()
  try {
    const s = newSession(b)
    await seed(b, s, [{ title: 'train', success: cond(0.72) }])
    await mandate(b, s, { runs: 3, maxStepsPerRun: 4 })
    b.qwk = 0.8
    globalThis.__llm.script.push(
      tcs('u1', 'task_update', { id: 't1', status: 'running' }),
      { content: 'started' },
      tcs('k1', 'task_check', { id: 't1' }),
      { content: 'checked' },
    )
    await send(b, s, 'go')
    await until(async () => (await view(b, s)).plan.finished, 8000, 'plan finished')
    const injects = mine(b, s)
    assert.equal(injects.length, 1)
    assert.equal(injects[0].payload.event, 'continue')
    assert.equal(injects[0].payload.maxTools, 'ask')
    assert.match(injects[0].payload.text, /This run is for t1 only/)
    assert.match(injects[0].payload.text, /metric.*final\.qwk >= 0\.72/)
    const v = await view(b, s)
    assert.equal(v.plan.tasks[0].status, 'done')
    assert.equal(v.autopilot.used, 1)
    assert.equal(v.autopilot.left, 2)
  } finally {
    await b.close()
  }
})

test('autopilot stops when the mandate runs are used up and does not start another', async () => {
  const b = await setup()
  try {
    const s = newSession(b)
    await seed(b, s, [{ title: 'train', success: cond(), maxRuns: 5 }])
    await mandate(b, s, { runs: 1 })
    for (let i = 0; i < 6; i++) {
      globalThis.__llm.script.push({ content: `r${i}` })
    }
    await send(b, s, 'go')
    await until(() => mine(b, s).length === 1, 5000, 'one autopilot run')
    await idle(b, s)
    await new Promise((r) => setTimeout(r, 400))
    assert.equal(mine(b, s).length, 1)
    assert.equal((await view(b, s)).decision.act, 'stop')
  } finally {
    await b.close()
  }
})

test('a hard failure gets one retry with the first attempt hidden; a second one ends the plan', async () => {
  const b = await setup()
  try {
    const s = newSession(b)
    await seed(b, s, [{ title: 'train', success: cond() }])
    await mandate(b, s, { runs: 6 })
    globalThis.__llm.script.push(
      tcs('u1', 'task_update', { id: 't1', status: 'running' }),
      { content: 'started' },
      // the autopilot run: the agent gives up (a hard failure), the plugin retries once
      tcs('f1', 'task_update', { id: 't1', status: 'failed', note: 'OOM at batch 64' }),
      { content: 'gave up' },
      // the retry run: gives up again
      tcs('f2', 'task_update', { id: 't1', status: 'failed', note: 'OOM again' }),
      { content: 'gave up again' },
    )
    await send(b, s, 'go')
    await until(async () => (await view(b, s)).plan.aborted, 10000, 'plan aborted')
    const rewinds = events(b, s, 'agent-loop.rewind')
    assert.equal(rewinds.length, 1, 'one rewind, no second')
    assert.equal(rewinds[0].payload.by, 'tasks')
    assert.match(rewinds[0].payload.note, /attempt 1 failed.*OOM at batch 64/)
    assert.deepEqual(
      mine(b, s).map((e) => e.payload.event),
      ['continue', 'retry'],
    )
    const t = (await view(b, s)).plan.tasks[0]
    assert.equal(t.status, 'failed')
    assert.equal(t.attempt, 2)
    assert.match(t.reason, /retry failed too/)
    // the retry run did not see the first attempt's work
    const retryReq = globalThis.__llm.requests
      .map((r) => JSON.stringify(r.messages))
      .find((m) => m.includes('[tasks:retry]'))
    assert.ok(retryReq.includes('attempt 1 failed'))
    assert.ok(!retryReq.includes('gave up"'), "the failed attempt's reply is hidden")
    assert.ok(events(b, s, 'tasks.event').some((e) => e.payload.retry && e.payload.rewound))
  } finally {
    await b.close()
  }
})

test('a failed verdict is not retried: the plan ends, no rewind', async () => {
  const b = await setup()
  try {
    const s = newSession(b)
    await seed(b, s, [{ title: 'train', success: cond(0.72) }])
    await mandate(b, s, { runs: 4 })
    b.qwk = 0.5
    globalThis.__llm.script.push(
      tcs('u1', 'task_update', { id: 't1', status: 'running' }),
      { content: 'started' },
      tcs('k1', 'task_check', { id: 't1' }),
      { content: 'it missed' },
    )
    await send(b, s, 'go')
    await until(async () => (await view(b, s)).plan.aborted, 8000, 'aborted')
    assert.equal(events(b, s, 'agent-loop.rewind').length, 0)
    assert.deepEqual(
      mine(b, s).map((e) => e.payload.event),
      ['continue'],
    )
    assert.match((await view(b, s)).plan.aborted, /t1 failed: condition not met/)
  } finally {
    await b.close()
  }
})

test('per-task maxRuns: with no verdict after its runs the task is a hard failure', async () => {
  const b = await setup()
  try {
    const s = newSession(b)
    await seed(b, s, [{ title: 'train', success: cond(), maxRuns: 1 }])
    await mandate(b, s, { runs: 8 })
    for (let i = 0; i < 10; i++) {
      globalThis.__llm.script.push({ content: `idle ${i}` })
    }
    await send(b, s, 'go')
    await until(async () => (await view(b, s)).plan.aborted, 10000, 'aborted')
    const t = (await view(b, s)).plan.tasks[0]
    assert.match(t.reason, /no verdict after 1 runs/)
    assert.ok(mine(b, s).length <= 8, 'never more runs than the mandate granted')
    assert.equal(events(b, s, 'agent-loop.rewind').length <= 1, true)
  } finally {
    await b.close()
  }
})

test('a wake that names the waiting task moves it back to running; a failing wake is a hard failure', async () => {
  const b = await setup()
  try {
    const s = newSession(b)
    await call(b, s, 'task_plan', {
      tasks: [{ title: 'train', success: cond() }],
    })
    await b.api('POST', `/tasks/${s}/approve`, {})
    await call(b, s, 'task_update', {
      id: 't1',
      status: 'waiting',
      wait: { on: 'run', ref: 'r1' },
    })
    assert.equal((await view(b, s)).plan.tasks[0].status, 'waiting')
    const wake = (data, run_id) =>
      b.kernel.store
        .open(s)
        .append(
          'inject',
          { source: 'trainer', event: 'run_exit', run_id, text: 'Run exited.', data },
          { actor: 'system' },
        )
    wake({ status: 'success' }, 'other')
    await new Promise((r) => setTimeout(r, 150))
    assert.equal((await view(b, s)).plan.tasks[0].status, 'waiting', 'another run does not wake it')
    wake({ status: 'success' }, 'r1')
    await until(async () => (await view(b, s)).plan.tasks[0].status === 'running', 3000, 'running')
    assert.equal((await view(b, s)).plan.tasks[0].pendingFailure, undefined)
    await call(b, s, 'task_update', { id: 't1', status: 'waiting', wait: { on: 'run', ref: 'r2' } })
    wake({ status: 'failure', exit_code: 137 }, 'r2')
    await until(async () => (await view(b, s)).plan.tasks[0].pendingFailure, 3000, 'failure noted')
  } finally {
    await b.close()
  }
})

test('a seeded plan is approved together with its mandate; the routes need a real plan and chat', async () => {
  const b = await setup()
  try {
    const s = newSession(b)
    assert.equal((await b.api('PUT', `/tasks/${s}/plan`, { tasks: [] })).status, 400)
    assert.equal(
      (
        await b.api('PUT', `/tasks/${s}/plan`, {
          tasks: [{ title: 'x', success: { ...cond(), tool: 'danger' } }],
        })
      ).status,
      400,
    )
    assert.equal((await b.api('GET', '/tasks/nope')).status, 404)
    assert.equal((await b.api('POST', `/tasks/${s}/approve`, {})).status, 409, 'nothing to approve')
    const r = await seed(b, s, [{ title: 'train', success: cond() }])
    assert.equal(r.status, 200)
    assert.equal(r.json.plan.status, 'draft')
    assert.equal(events(b, s).filter((e) => e.kind !== 'session').length, 0, 'the log is untouched')
    await mandate(b, s, { runs: 2 })
    await until(async () => (await view(b, s)).plan.status === 'approved', 3000, 'approved')
    assert.equal((await view(b, s)).autopilot.runs, 2)
  } finally {
    await b.close()
  }
})
