/**
 * scheduler plugin: the scheduling math (schedule.js) and the plugin in a kernel: prompt jobs,
 * missed runs after downtime (restart on the same home), archived / restored / deleted chats,
 * the agent's tools (approval, limits, chains), tool jobs with on_approval, tools mode, plugin
 * actions.
 *
 * Example:
 *   REPO=$PWD node --test tests/scheduler.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { boot, newSession, events, until, tmp } from './helpers.mjs'
import {
  countBetween,
  decide,
  nextAfter,
  parseDuration,
  parseWhen,
  upcoming,
} from '../plugins/scheduler/schedule.ts'
import { parseArgs } from '../plugins/scheduler/ui/common.ts'

const P = ['fake-llm', 'agent-loop', 'approvals', 'scheduler']
const H = 3600e3
/** Kernel config with a scheduler that starts checking at once. */
const cfg = (extra = {}) => ({
  plugins: { config: { scheduler: { startupDelaySeconds: 0, ...extra } } },
})
/** Create a job through the API. */
const create = (b, body) => b.api('POST', '/scheduler/jobs', body)
/** Payloads of a session's events of one kind. */
const payloads = (b, s, kind) => events(b, s, kind).map((e) => e.payload)

test('schedule.js: durations, parsing, next runs, counting', () => {
  const now = Date.UTC(2026, 11, 4, 10, 0, 0) // 15:30 in Asia/Calcutta
  const tz = 'Asia/Calcutta'
  assert.equal(parseDuration('1h30m'), 1.5 * H)
  assert.equal(parseDuration('90s'), 90e3)
  assert.throws(() => parseDuration('10 minutes'), /not a duration/)
  assert.deepEqual(parseWhen('in 10m', { now, tz }), { type: 'once', at: now + 600e3 })
  const at = parseWhen('at 09:00', { now, tz })
  assert.equal(new Date(at.at).toISOString(), '2026-12-05T03:30:00.000Z', 'next 09:00 IST')
  const iso = parseWhen('at 2026-12-05 09:00', { now, tz })
  assert.equal(iso.at, at.at)
  assert.equal(parseWhen('at 2026-12-05T09:00+00:00', { now, tz }).at, Date.UTC(2026, 11, 5, 9))
  assert.throws(() => parseWhen('at 2026-12-01 09:00', { now, tz }), /in the past/)
  assert.deepEqual(parseWhen('weekdays 09:00', { now, tz }), {
    type: 'cron',
    cron: '0 9 * * 1-5',
    tz,
  })
  assert.throws(() => parseWhen('cron 61 * * * *', { now, tz }), /bad cron/)
  assert.throws(() => parseWhen('tomorrow', { now, tz }), /cannot read/)

  const every = parseWhen('every 1h', { now, tz })
  assert.equal(nextAfter(every, now), now + H)
  assert.equal(nextAfter(every, now + 2.5 * H), now + 3 * H, 'anchored: no drift')
  assert.equal(nextAfter(every, now, now + 30 * 60e3), null, 'past until')
  assert.deepEqual(upcoming(every, now, 3), [now + H, now + 2 * H, now + 3 * H])
  assert.equal(countBetween(every, now + H, now + 4 * H), 4)
  const daily = parseWhen('daily 09:00', { now, tz })
  assert.equal(countBetween(daily, nextAfter(daily, now), nextAfter(daily, now) + 3 * 24 * H), 4)
})

test('schedule.js: decide() for late jobs (grace, catch up once, skip, max late)', () => {
  const now = Date.UTC(2026, 11, 4, 10)
  const every = { type: 'every', everyMs: H, anchor: now - 10 * H }
  const g = { graceMs: 5 * 60e3 }
  const rep = { when: every, next: now - 3 * H, missed: 'skip' }
  assert.deepEqual(decide({ ...rep, next: now - 60e3 }, now, g), {
    action: 'run',
    lateMs: 60e3,
    missed: 1,
    next: now + H,
  })
  const skipped = decide(rep, now, g)
  assert.equal(skipped.action, 'skip')
  assert.equal(skipped.missed, 4, 'now-3h, -2h, -1h and now')
  assert.equal(skipped.next, now + H, 'never several runs in a row')
  assert.equal(decide({ ...rep, missed: 'once' }, now, g).action, 'catchup')
  const once = { when: { type: 'once', at: now - 2 * H }, next: now - 2 * H, missed: 'once' }
  const c = decide(once, now, g)
  assert.equal(c.action, 'catchup')
  assert.equal(c.next, null, 'a one-off has no next run')
  assert.equal(decide({ ...once, maxLateMs: H }, now, g).action, 'skip', 'later than max late')
})

test('/schedule arguments', () => {
  assert.deepEqual(parseArgs(['in', '20m', 'check', 'the', 'job']), {
    when: 'in 20m',
    prompt: 'check the job',
  })
  assert.deepEqual(
    parseArgs(['every', '1h', '--max', '12', '--tools', 'ask', '--skip-busy', 'poll']),
    { when: 'every 1h', max_runs: 12, tools: 'ask', if_busy: 'skip', prompt: 'poll' },
  )
  assert.equal(parseArgs(['at', '2026-12-05', '09:00', 'x']).when, 'at 2026-12-05 09:00')
  assert.equal(parseArgs(['cron', '0 9 * * 1-5', 'x']).when, 'cron 0 9 * * 1-5')
  assert.equal(parseArgs(['cron', '0', '9', '*', '*', '1-5', 'x']).when, 'cron 0 9 * * 1-5')
  assert.deepEqual(parseArgs(['every', '10m', '--tool', 't', '--args', '{"a":1}']).action, {
    type: 'tool',
    name: 't',
    args: { a: 1 },
  })
  assert.throws(() => parseArgs(['soon', 'x']), /start with.*schedule help/)
  assert.throws(() => parseArgs(['in', '5m']), /give a prompt/)
})

test('prompt job: fires as an inject, the agent runs, the one-off is removed as completed', async () => {
  const b = await boot({ plugins: P, config: cfg() })
  try {
    const s = newSession(b)
    globalThis.__llm.script.push({ content: 'pong' })
    const r = await create(b, { session: s, when: 'in 1s', prompt: 'ping' })
    assert.equal(r.status, 201, r.text)
    assert.equal(r.json.job.max_runs, 1)
    await until(() => events(b, s, 'assistant').length, 5000, 'reply')
    const inj = payloads(b, s, 'inject')[0]
    assert.equal(inj.source, 'scheduler')
    assert.equal(inj.text, 'ping')
    assert.equal(inj.run_id, `${r.json.job.id}:1`)
    await until(() => payloads(b, s, 'scheduler.removed').length, 3000, 'removed')
    assert.equal(payloads(b, s, 'scheduler.removed')[0].reason, 'completed')
    assert.equal((await b.api('GET', `/scheduler/jobs?session=${s}`)).json.jobs.length, 0)
    const bad = await create(b, { session: s, when: 'every 10s', prompt: 'x' })
    assert.equal(bad.status, 400)
    assert.match(bad.json.error.message, /at most every 60s/)
    const auto = await create(b, { session: s, when: 'in 1h', prompt: 'x', tools: 'auto' })
    assert.match(auto.json.error.message, /cannot loosen/)
  } finally {
    await b.close()
  }
})

test('downtime: a one-off catches up once (marked late), a repeating job skips and says so', async () => {
  const home = tmp()
  let b = await boot({ plugins: P, config: cfg(), home })
  let s
  try {
    s = newSession(b)
    assert.equal((await create(b, { session: s, when: 'in 1h', prompt: 'remind me' })).status, 201)
    assert.equal((await create(b, { session: s, when: 'every 1h', prompt: 'poll' })).status, 201)
    assert.equal(
      (await create(b, { session: s, when: 'in 1h', prompt: 'stale', max_late: '1h' })).status,
      201,
    )
  } finally {
    await b.close()
  }
  // the kernel was "down" for 3 hours: move every job's due time into the past
  const file = path.join(home, 'plugins/scheduler/jobs.json')
  const st = JSON.parse(fs.readFileSync(file, 'utf8'))
  for (const j of st.jobs) {
    j.next = Date.now() - 3 * H
    if (j.when.type === 'once') {
      j.when.at = j.next
    } else {
      j.when.anchor = j.next - j.when.everyMs
    }
  }
  fs.writeFileSync(file, JSON.stringify(st))
  b = await boot({ plugins: P, config: cfg(), home })
  try {
    globalThis.__llm.script.push({ content: 'ok' })
    await until(() => payloads(b, s, 'scheduler.skipped').length >= 2, 5000, 'skips')
    await until(() => events(b, s, 'assistant').length, 5000, 'catch-up run')
    const [inj] = payloads(b, s, 'inject')
    assert.match(
      inj.text,
      /^\(Scheduled for .+; running 3h late because the harness was not running\.\) remind me$/,
    )
    const fired = payloads(b, s, 'scheduler.fired')
    assert.equal(fired.length, 1, 'only the one-off ran, once')
    assert.equal(fired[0].catchup, true)
    const skipped = payloads(b, s, 'scheduler.skipped')
    const rep = skipped.find((x) => x.policy === 'skip')
    assert.match(rep.reason, /harness was not running/)
    assert.equal(rep.missed, 4)
    assert.ok(
      skipped.some((x) => x.policy === 'once'),
      'past max_late: skipped, not run',
    )
    const { jobs } = (await b.api('GET', `/scheduler/jobs?session=${s}`)).json
    assert.equal(jobs.length, 1, 'the repeating job stays')
    assert.ok(jobs[0].next > Date.now(), 'and its next run is in the future')
  } finally {
    await b.close()
  }
})

test('archive pauses, restore resumes (runs in between skipped), delete removes with a record', async () => {
  const b = await boot({ plugins: P, config: cfg() })
  try {
    const s = newSession(b)
    const { job } = (await create(b, { session: s, when: 'every 1h', prompt: 'p' })).json
    assert.equal((await b.api('POST', `/sessions/${s}/archive`)).status, 200)
    let jobs = (await b.api('GET', '/scheduler/jobs')).json.jobs
    assert.equal(jobs[0].paused, 'archived')
    assert.equal((await b.api('POST', `/archive/${s}/restore`)).status, 200)
    jobs = (await b.api('GET', '/scheduler/jobs')).json.jobs
    assert.equal(jobs[0].paused, null)
    assert.deepEqual(
      payloads(b, s, 'scheduler.paused').map((p) => p.reason),
      ['chat archived'],
    )
    assert.match(payloads(b, s, 'scheduler.resumed')[0].reason, /chat restored/)
    assert.equal((await b.api('DELETE', `/sessions/${s}`)).status, 200)
    const r = (await b.api('GET', '/scheduler/jobs?removed=1')).json
    assert.equal(r.jobs.length, 0)
    assert.equal(r.removed.at(-1).id, job.id)
    assert.equal(r.removed.at(-1).reason, 'session deleted')
  } finally {
    await b.close()
  }
})

test('agent tools: schedule_create always asks and shows when; limits; no plugin actions', async () => {
  const b = await boot({ plugins: P, config: cfg() })
  try {
    const s = newSession(b)
    const call = (id, args) => ({
      toolCalls: [{ id, name: 'schedule_create', arguments: JSON.stringify(args) }],
    })
    globalThis.__llm.script.push(
      call('c1', { when: 'every 1h', prompt: 'poll' }),
      call('c2', { when: 'every 1h', prompt: 'poll', max_runs: 3 }),
      call('c3', { when: 'in 1h', action: { type: 'plugin', name: 'test.ping' } }),
      { content: 'done' },
    )
    await b.api('POST', `/agent-loop/sessions/${s}/message`, {
      text: 'set it up',
      settings: { tools: 'auto' },
    })
    for (const id of ['c1', 'c2', 'c3']) {
      await until(
        () => payloads(b, s, 'approval_request').some((p) => p.call_id === id),
        5000,
        `approval for ${id}`,
      )
      const req = payloads(b, s, 'approval_request').find((p) => p.call_id === id)
      assert.match(req.reason, /next: /, 'the card says when it would run')
      await b.api('POST', `/approvals/${id}`, { session: s, granted: true })
    }
    await until(() => events(b, s, 'assistant').length >= 4, 5000, 'run end')
    const results = payloads(b, s, 'tool_result')
    assert.match(results[0].content, /needs max_runs or until/)
    assert.match(results[1].content, /^Scheduled j-/)
    assert.match(results[2].content, /only the user can schedule plugin actions/)
    const { jobs } = (await b.api('GET', `/scheduler/jobs?session=${s}`)).json
    assert.equal(jobs.length, 1)
    assert.equal(jobs[0].created_by, 'agent')
    assert.equal(jobs[0].max_runs, 3)
  } finally {
    await b.close()
  }
})

test('tool job: dispatched as actor scheduler; on_approval deny stops it and logs why', async () => {
  const b = await boot({ plugins: P, config: cfg() })
  try {
    const ran = []
    b.kernel.tools.register(
      {
        name: 'poke',
        description: 'd',
        tier: 'ACT',
        parameters: { type: 'object', properties: {} },
        run: () => (ran.push(1), 'poked'),
      },
      'test',
    )
    b.kernel.tools.register(
      { name: 'peek', description: 'd', tier: 'READ', run: () => (ran.push(2), 'peeked') },
      'test',
    )
    b.kernel.tools.register(
      {
        name: 'boom',
        description: 'd',
        tier: 'READ',
        run: () => {
          throw new Error('disk full')
        },
      },
      'test',
    )
    const s = newSession(b)
    // a tool that fails (ok: false from the dispatcher) is a failed run
    await create(b, { session: s, when: 'in 1s', action: { type: 'tool', name: 'boom' } })
    /** Whether a failed run with this reason was logged. */
    const failedWith = (re) => payloads(b, s, 'scheduler.failed').some((p) => re.test(p.reason))
    await until(() => failedWith(/disk full/), 5000, 'failed tool')
    const r = await create(b, {
      session: s,
      when: 'in 1s',
      action: { type: 'tool', name: 'poke', args: {} },
      on_approval: 'deny',
    })
    assert.match(r.json.warnings.join(), /ACT: each run may need approval/)
    await create(b, { session: s, when: 'in 1s', action: { type: 'tool', name: 'peek' } })
    await until(() => failedWith(/on_approval: deny/), 5000, 'failed')
    await until(() => ran.includes(2), 3000, 'READ tool ran')
    assert.ok(!ran.includes(1), 'the ACT tool never ran')
    assert.ok(events(b, s, 'tool_call').every((e) => e.actor !== 'agent'))
    const nope = await create(b, {
      session: s,
      when: 'in 1h',
      action: { type: 'tool', name: 'nope' },
    })
    assert.match(nope.json.error.message, /no tool "nope"/)
  } finally {
    await b.close()
  }
})

test('tools mode off for a scheduled prompt run; plugin actions are user-only', async () => {
  const b = await boot({ plugins: P, config: cfg() })
  try {
    const s = newSession(b)
    const sched = b.kernel.services.get('scheduler').impl
    const got = []
    sched.action('test.ping', { describe: 'ping', run: (args, ctx) => got.push([args, ctx.job]) })
    assert.throws(() => sched.action('test.ping', { run() {} }), /already registered/)
    const r = await sched.create({
      session: s,
      when: 'in 1s',
      action: { type: 'plugin', name: 'test.ping', args: { a: 1 } },
    })
    await until(() => got.length, 5000, 'plugin action')
    assert.deepEqual(got[0], [{ a: 1 }, r.job.id])

    globalThis.__llm.script.push({ content: 'ok' })
    await create(b, { session: s, when: 'in 1s', prompt: 'look', tools: 'off' })
    await until(() => events(b, s, 'assistant').length, 5000, 'run')
    const req = globalThis.__llm.requests.at(-1)
    assert.ok(!req.tools?.length, 'no tools offered in a tools: off run')
  } finally {
    await b.close()
  }
})
