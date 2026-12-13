/**
 * Agent-loop rewind: `agent-loop.rewind` hides what the agent did in a range of events from the
 * model (render), keeps the user's messages and the prefix byte for byte, and `agent.rewind` refuses
 * what would leave a dangling tool call or a summary that still carries the range.
 *
 * Example:
 *   REPO=$PWD node --test tests/rewind.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { boot, newSession, events, until } from './helpers.mjs'
import { render, applyRewinds, rewindsOf } from '../plugins/agent-loop/render.ts'

const P = ['fake-llm', 'agent-loop', 'approvals']
/** One log event. */
const ev = (seq, kind, payload = {}) => ({ seq, kind, payload })
/** A log with a failed attempt, a user message inside it, a rewind and a retry. */
const log = () => [
  ev(1, 'user', { text: 'go' }),
  ev(2, 'assistant', { text: 'a1', tool_calls: [{ id: 'c1', name: 't', args: {} }] }),
  ev(3, 'tool_result', { call_id: 'c1', ok: true, content: 'r1' }),
  ev(4, 'assistant', { text: 'a2', tool_calls: [{ id: 'c2', name: 't', args: {} }] }),
  ev(5, 'user', { text: 'also X' }),
  ev(6, 'tool_result', { call_id: 'c2', ok: true, content: 'r2' }),
  ev(7, 'agent-loop.rewind', { from: 1, upto: 6, note: 'attempt 1 failed: OOM' }),
  ev(8, 'inject', { source: 'tasks', event: 'retry', text: 'again' }),
  ev(9, 'assistant', { text: 'fresh' }),
]

test('render: a rewind hides the agent work in its range, keeps user messages, puts the note first', () => {
  const m = render(log())
  assert.deepEqual(
    m.map((x) => [x.role, x.content]),
    [
      ['user', 'go'],
      ['user', '[agent-loop:rewind] attempt 1 failed: OOM'],
      ['user', 'also X'],
      ['user', '[tasks:retry] again'],
      ['assistant', 'fresh'],
    ],
  )
  assert.ok(!m.some((x) => x.role === 'tool'), 'no tool results of the hidden range')
})

test('render: the prefix before `from` renders byte for byte as without the rewind', () => {
  const before = render(log().slice(0, 1))
  const after = render(log())
  assert.deepEqual(after.slice(0, before.length), before)
})

test('render: rewinds are ignored when malformed or not after their range; the log is not changed', () => {
  const l = log()
  const copy = JSON.stringify(l)
  const bad = [
    ...l.slice(0, 6),
    ev(7, 'agent-loop.rewind', { from: 1, upto: 9, note: 'range after the event' }),
    ev(8, 'agent-loop.rewind', { from: 'x', upto: 3, note: 'n' }),
  ]
  assert.equal(rewindsOf(bad).length, 0)
  assert.equal(render(bad).length, render(l.slice(0, 6)).length)
  render(l)
  assert.equal(JSON.stringify(l), copy)
})

test('render: a rewind composes with a summary (applied once, in the part after it)', () => {
  const l = [
    ev(1, 'system', { text: 'sys' }),
    ev(2, 'user', { text: 'old' }),
    ev(3, 'assistant', { text: 'old reply' }),
    ev(4, 'summary', { v: 2, from: -1, upto: 3, text: 'notes' }),
    ev(5, 'user', { text: 'go' }),
    ev(6, 'assistant', { text: 'bad try' }),
    ev(7, 'agent-loop.rewind', { from: 5, upto: 6, note: 'N' }),
    ev(8, 'assistant', { text: 'good try' }),
  ]
  const txt = render(l).map((m) => String(m.content))
  assert.ok(txt.some((t) => t.includes('notes')))
  assert.equal(txt.filter((t) => t.includes('[agent-loop:rewind] N')).length, 1)
  assert.ok(!txt.some((t) => t.includes('bad try')))
  assert.ok(txt.includes('good try'))
})

/** A scripted model reply that calls one tool. */
const tc = (id, name) => ({ toolCalls: [{ id, name, arguments: '{}' }] })
/** POST a message to the agent loop. */
const send = (b, s, body) => b.api('POST', `/agent-loop/sessions/${s}/message`, body)
/** Wait until the session's run has finished. */
const idle = (b, s) =>
  until(
    async () => !(await b.api('GET', `/agent-loop/sessions/${s}/status`)).json.running,
    5000,
    'idle',
  )

test('agent.rewind: appends the event, the next request omits the range, bad ranges are refused', async () => {
  const b = await boot({ plugins: P })
  try {
    b.kernel.tools.register(
      { name: 'look', description: 'd', tier: 'READ', run: () => 'R' },
      'test',
    )
    const agent = b.kernel.services.get('agent').impl
    const s = newSession(b)
    globalThis.__llm.script.push(tc('c1', 'look'), { content: 'first done' })
    await send(b, s, { text: 'go', settings: { tools: 'auto' } })
    await idle(b, s)
    const all = events(b, s)
    const userSeq = all.find((e) => e.kind === 'user').seq
    const last = all.at(-1).seq
    // a boundary inside a tool call is refused
    const call = all.find((e) => e.kind === 'assistant' && e.payload.tool_calls?.length)
    const inside = agent.rewind(s, { from: call.seq, upto: last, note: 'x' })
    assert.equal(inside.ok, false)
    assert.match(inside.reason, /inside the tool call/)
    assert.equal(agent.rewind(s, { from: 5, upto: 3, note: 'x' }).ok, false)
    assert.equal(agent.rewind(s, { from: userSeq, upto: last + 50, note: 'x' }).ok, false)
    const r = agent.rewind(s, {
      from: userSeq,
      upto: last,
      note: 'attempt 1 failed: OOM',
      by: 'tasks',
    })
    assert.equal(r.ok, true)
    assert.equal(events(b, s, 'agent-loop.rewind')[0].payload.by, 'tasks')
    globalThis.__llm.script.push({ content: 'fresh' })
    await send(b, s, { text: 'again', settings: { tools: 'auto' } })
    await idle(b, s)
    const req = globalThis.__llm.requests.at(-1).messages.map((m) => String(m.content))
    assert.ok(req.some((t) => t.includes('attempt 1 failed: OOM')))
    assert.ok(!req.some((t) => t === 'first done'), 'the hidden reply is not in the request')
    assert.ok(req.includes('go') && req.includes('again'))
    assert.ok(
      events(b, s, 'assistant').some((e) => e.payload.text === 'first done'),
      'still in the log',
    )
  } finally {
    await b.close()
  }
})

test('agent.rewind: refused while a run is active', async () => {
  const b = await boot({ plugins: P })
  try {
    let release
    const gate = new Promise((r) => (release = r))
    b.kernel.tools.register(
      { name: 'slow', description: 'd', tier: 'READ', run: async () => (await gate, 'R') },
      'test',
    )
    const agent = b.kernel.services.get('agent').impl
    const s = newSession(b)
    globalThis.__llm.script.push(tc('c1', 'slow'), { content: 'ok' })
    await send(b, s, { text: 'go', settings: { tools: 'auto' } })
    await until(() => events(b, s, 'tool_call').length, 3000, 'tool call')
    assert.throws(() => agent.rewind(s, { from: 1, upto: 2, note: 'x' }), /running/)
    release()
    await idle(b, s)
  } finally {
    await b.close()
  }
})
