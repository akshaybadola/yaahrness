/**
 * Trajectory viewer: the model (steps and totals) and its routes.
 *
 * Example:
 *   node --test tests/trajectory.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { boot, newSession } from './helpers.mjs'
import { trajectory } from '../plugins/trajectory/model.ts'

/** A session log fragment as the kernel writes it. */
const LOG = [
  { seq: 1, ts: 100, kind: 'session', actor: 'user', payload: { title: 'Demo' } },
  { seq: 2, ts: 101, kind: 'user', actor: 'user', payload: { text: 'train it' } },
  { seq: 3, ts: 101.5, kind: 'request', actor: 'agent', payload: { model: 'gpt-x', tools: true } },
  {
    seq: 4,
    ts: 103,
    kind: 'assistant',
    actor: 'agent',
    payload: {
      text: '',
      tool_calls: [{ id: 'c1', name: 'trainer_launch_run' }],
      usage: { prompt_tokens: 1000, completion_tokens: 50 },
    },
  },
  {
    seq: 5,
    ts: 103.1,
    kind: 'tool_call',
    actor: 'agent',
    payload: { call_id: 'c1', name: 'trainer_launch_run', args: { config_ref: 'x' }, tier: 'ACT' },
  },
  {
    seq: 6,
    ts: 103.2,
    kind: 'approval_request',
    actor: 'system',
    payload: { call_id: 'c1', reason: 'ask' },
  },
  {
    seq: 7,
    ts: 110,
    kind: 'approval',
    actor: 'user',
    payload: { call_id: 'c1', granted: true, by: 'user' },
  },
  {
    seq: 8,
    ts: 111,
    kind: 'tool_result',
    actor: 'system',
    payload: { call_id: 'c1', ok: true, content: 'run r1', duration_ms: 900 },
  },
  {
    seq: 9,
    ts: 200,
    kind: 'inject',
    actor: 'telegram',
    payload: { source: 'telegram', event: 'message', text: 'do X', untrusted: true },
  },
  {
    seq: 10,
    ts: 201,
    kind: 'llm_call',
    actor: 'discovery',
    payload: {
      purpose: 'judge',
      response: { content: 'ok', usage: { prompt_tokens: 10, completion_tokens: 2 } },
    },
  },
  {
    seq: 11,
    ts: 202,
    kind: 'tool_call',
    actor: 'agent',
    payload: { call_id: 'c2', name: 'trainer_kill', tier: 'ACT' },
  },
  {
    seq: 12,
    ts: 202.1,
    kind: 'tool_result',
    actor: 'system',
    payload: { call_id: 'c2', ok: false, denied: true, content: 'Denied' },
  },
]

test('trajectory model: steps, tool lifecycle, wakes, plugin model calls, totals', () => {
  const { steps, stats } = trajectory(LOG)
  assert.deepEqual(
    steps.map((s) => s.type),
    ['user', 'model', 'reply', 'tool', 'wake', 'plugin-model', 'tool'],
  )
  const reply = steps[2]
  assert.equal(reply.latencyS, 1.5)
  assert.equal(reply.title, 'calls trainer_launch_run')
  const tool = steps[3]
  assert.equal(tool.status, 'ok')
  assert.deepEqual(tool.approval, { asked: 6, reason: 'ask', granted: true, by: 'user' })
  assert.equal(tool.durationMs, 900)
  assert.equal(steps[4].untrusted, true)
  assert.equal(steps[6].status, 'denied')
  assert.equal(stats.modelCalls, 1)
  assert.equal(stats.pluginModelCalls, 1)
  assert.deepEqual(stats.tokens, { prompt: 1010, completion: 52, cached: 0 })
  assert.deepEqual(stats.tools, { trainer_launch_run: 1, trainer_kill: 1 })
  assert.equal(stats.denied, 1)
  assert.deepEqual(stats.approvals, { asked: 1, granted: 1, refused: 0 })
  assert.equal(stats.wakes, 1)
  assert.equal(stats.durationS, 102.1)
})

test('trajectory routes: page, session list, one session', async () => {
  const b = await boot({ plugins: ['trajectory'] })
  try {
    const s = newSession(b)
    b.kernel.store.open(s).append('inject', { source: 'x', text: 'hello' }, { actor: 'test' })
    const page = await b.fetch(`${b.base}/trajectory/`)
    assert.equal(page.status, 200)
    assert.match(await page.text(), /<title>Trajectories<\/title>/)
    const list = await (await b.fetch(`${b.base}/trajectory/sessions`)).json()
    assert.ok(list.sessions.some((x) => x.id === s))
    const t = await (await b.fetch(`${b.base}/trajectory/sessions/${s}`)).json()
    assert.equal(t.session.id, s)
    assert.equal(t.steps.at(-1).type, 'wake')
    assert.equal((await b.fetch(`${b.base}/trajectory/sessions/nope`)).status, 404)
  } finally {
    await b.close()
  }
})

test('summary steps name their range, merges, parts and the pinned request', () => {
  const at = (seq, payload) => ({ seq, ts: seq, kind: 'summary', actor: 'agent', payload })
  const { steps } = trajectory([
    at(1, { upto: 7, text: 'old' }),
    at(2, { v: 2, from: 7, upto: 12, text: 'n', pin: [3], chunk: { i: 1, n: 2 } }),
    at(3, { v: 2, from: -1, upto: 7, text: 'm', merged: [1, 2] }),
  ])
  assert.deepEqual(
    steps.map((x) => x.title),
    [
      'summary of events ≤ 7',
      'summary of events #8–#12 (part 1/2, request #3 pinned)',
      'summary of events #0–#7 (merged 2)',
    ],
  )
})

test('compaction events and goal info show up as summary steps', () => {
  const { steps } = trajectory([
    {
      seq: 1,
      ts: 1,
      kind: 'summary',
      actor: 'agent',
      payload: {
        v: 2,
        from: -1,
        upto: 7,
        text: 'n',
        goal: { lines: ['a (#2)'], dropped: 0, carried: true },
      },
    },
    {
      seq: 2,
      ts: 2,
      kind: 'agent-loop.compaction',
      actor: 'agent-loop',
      payload: {
        v: 1,
        trigger: 'messages',
        range: { from: 0, upto: 7 },
        keptMessages: 3,
        before: 900,
        after: 400,
      },
    },
  ])
  assert.deepEqual(
    steps.map((x) => [x.type, x.title]),
    [
      ['summary', 'summary of events #0–#7 (goal 1 line(s), carried)'],
      ['summary', 'compaction (messages) of events #0–#7, kept 3 messages, ≈900 → 400 tokens'],
    ],
  )
})
