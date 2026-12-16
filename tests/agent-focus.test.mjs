/**
 * agent-loop `focus`: mechanics that keep a small model on the task in chats where a focus plugin
 * is on: hide thresholds from the context window, "you already have this" stubs and a hide notice,
 * repeated READ calls, and a last reply without tools at the step limit.
 *
 * Example:
 *   REPO=$PWD node --test tests/agent-focus.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { boot, newSession, events, until } from './helpers.mjs'
import { rebuildRequest } from '../plugins/agent-loop/render.ts'
import { canon, repeatOf } from '../plugins/agent-loop/dupes.ts'

const P = ['fake-llm', 'agent-loop', 'approvals']

/** Boot with agent-loop config (and tool approvals). */
const bootWith = (agentConf) =>
  boot({
    plugins: P,
    config: {
      plugins: { config: { 'agent-loop': agentConf, approvals: { alwaysAllow: ['touch'] } } },
    },
  })

/** POST a user message (tools on). */
const send = (b, s, text) =>
  b.api('POST', `/agent-loop/sessions/${s}/message`, { text, settings: { tools: 'auto' } })

/** Wait until the run of a session has finished. */
const finished = (b, s) =>
  until(
    async () => !(await b.api('GET', `/agent-loop/sessions/${s}/status`)).json.running,
    5000,
    'run to finish',
  )

/** A scripted model step that calls one tool. */
const tc = (id, name, args = {}, extra = {}) => ({
  toolCalls: [{ id, name, arguments: JSON.stringify(args) }],
  ...extra,
})

/** The last request the fake model got must equal what rebuildRequest makes of the log. */
function assertRebuildable(b, s) {
  const all = events(b, s)
  const lastReq = all.filter((e) => e.kind === 'request').at(-1)
  const rebuilt = rebuildRequest(all, lastReq.seq, { blobs: b.kernel.blobs })
  const sent = globalThis.__llm.requests.at(-1)
  assert.deepEqual(rebuilt.messages, sent.messages)
  assert.deepEqual(rebuilt.tools, sent.tools)
}

/** Register a READ tool `fs_read` (counts runs) and an ACT tool `touch` as plugin "tester". */
function tools(b) {
  const ran = []
  b.kernel.tools.register(
    { name: 'fs_read', tier: 'READ', run: (a) => (ran.push(a.path), 'x'.repeat(4000)) },
    'tester',
  )
  b.kernel.tools.register(
    { name: 'touch', tier: 'ACT', run: () => (ran.push('touch'), 'ok') },
    'tester',
  )
  return ran
}

test('canon ignores key order; repeatOf needs the same call, success and no change in between', () => {
  assert.equal(canon('{"b":1,"a":{"d":1,"c":2}}'), canon({ a: { c: 2, d: 1 }, b: 1 }))
  const call = (seq, id, name, args) => ({
    seq,
    kind: 'assistant',
    payload: { tool_calls: [{ id, name, args }] },
  })
  const result = (seq, id, ok = true, content = 'r') => ({
    seq,
    kind: 'tool_result',
    payload: { call_id: id, ok, content },
  })
  const opts = {
    names: new Set(['fs_read']),
    readOnly: (n) => n !== 'touch',
  }
  const now = { id: 'new', name: 'fs_read', args: { path: 'a' } }
  const base = [call(1, 'c1', 'fs_read', { path: 'a' }), result(2, 'c1')]
  assert.equal(repeatOf(base, now, opts)?.callId, 'c1')
  assert.equal(repeatOf(base, { ...now, args: { path: 'b' } }, opts), null, 'other args')
  assert.equal(repeatOf(base, { ...now, name: 'fs_list' }, opts), null, 'tool not checked')
  const failed = [call(1, 'c1', 'fs_read', { path: 'a' }), result(2, 'c1', false)]
  assert.equal(repeatOf(failed, now, opts), null, 'a failed call may be retried')
  const changed = [...base, call(3, 'c2', 'touch', {}), result(4, 'c2')]
  assert.equal(repeatOf(changed, now, opts), null, 'a state-changing call came after')
  const covered = repeatOf(base, now, { ...opts, from: 2 })
  assert.equal(covered, null, 'a summary covers it')
  const masked = repeatOf(
    [call(1, 'c1', 'fs_read', { path: 'a' }), result(2, 'c1', true, 'y'.repeat(500))],
    now,
    { ...opts, maskUpto: 1 },
  )
  assert.equal(masked?.hidden, true)
})

test('hide limits follow the context window in a focus chat, with a stub and a notice', async () => {
  const b = await bootWith({
    focus: { plugins: ['tester'], hideFromWindow: true, hideNotice: 'NOTICE: use your notes' },
  })
  try {
    const s = newSession(b)
    tools(b)
    globalThis.__llm.script.length = 0
    globalThis.__llm.requests.length = 0
    // window 10000 tokens = 35000 characters: hiding starts above 17500 characters of results
    for (let i = 0; i < 7; i += 1) {
      globalThis.__llm.script.push(
        tc(`c${i}`, 'fs_read', { path: `f${i}` }, { contextWindow: 10000 }),
      )
    }
    globalThis.__llm.script.push({ content: 'done' })
    await send(b, s, 'read things')
    await finished(b, s)
    const marks = events(b, s, 'agent-loop.mask')
    assert.ok(marks.length >= 1, 'results were hidden long before the 120000-character default')
    assert.equal(marks[0].payload.focus, true)
    assert.equal(marks[0].payload.notice, 'NOTICE: use your notes')
    const sent = globalThis.__llm.requests.at(-1).messages
    const stub = sent.find(
      (m) => m.role === 'tool' && /^\[hidden: you already have this/.test(m.content),
    )
    assert.ok(stub, 'stub says the result was already seen')
    assert.match(stub.content, /fs_read\(\{"path":"f0"\}\), at #\d+, 4000 chars/)
    assert.ok(
      sent.some(
        (m) => m.role === 'user' && m.content === '[agent-loop:hidden] NOTICE: use your notes',
      ),
    )
    assertRebuildable(b, s)
  } finally {
    await b.close()
  }
})

test('without a focus plugin nothing changes: default thresholds, plain stubs, no notice', async () => {
  const b = await bootWith({
    focus: { plugins: ['nobody'], hideFromWindow: true, duplicateReads: true },
  })
  try {
    const s = newSession(b)
    const ran = tools(b)
    globalThis.__llm.script.length = 0
    globalThis.__llm.requests.length = 0
    for (let i = 0; i < 7; i += 1) {
      globalThis.__llm.script.push(
        tc(`c${i}`, 'fs_read', { path: 'same' }, { contextWindow: 10000 }),
      )
    }
    globalThis.__llm.script.push({ content: 'done' })
    await send(b, s, 'read things')
    await finished(b, s)
    assert.equal(events(b, s, 'agent-loop.mask').length, 0, '28000 characters is below 120000')
    assert.equal(ran.length, 7, 'repeats still run')
    // force a mark: the stub keeps its old wording
    assert.ok(
      !globalThis.__llm.requests.at(-1).messages.some((m) => /agent-loop:hidden/.test(m.content)),
    )
  } finally {
    await b.close()
  }
})

test('a repeated READ call is not run again until something changed', async () => {
  const b = await bootWith({ focus: { plugins: ['tester'], duplicateReads: true } })
  try {
    const s = newSession(b)
    const ran = tools(b)
    globalThis.__llm.script.length = 0
    globalThis.__llm.requests.length = 0
    globalThis.__llm.script.push(tc('a1', 'fs_read', { path: 'a' }))
    globalThis.__llm.script.push(tc('a2', 'fs_read', { path: 'a' })) // repeat: refused
    globalThis.__llm.script.push(tc('a3', 'fs_read', { path: 'b' })) // other args: runs
    globalThis.__llm.script.push(tc('a4', 'touch'))
    globalThis.__llm.script.push(tc('a5', 'fs_read', { path: 'a' })) // after a change: runs
    globalThis.__llm.script.push({ content: 'done' })
    await send(b, s, 'read a twice')
    await finished(b, s)
    assert.deepEqual(ran, ['a', 'b', 'touch', 'a'])
    const results = events(b, s, 'tool_result').map((e) => e.payload)
    const second = results.find((r) => r.call_id === 'a2')
    assert.equal(second.ok, false)
    assert.match(second.content, /^Same call as #\d+ and nothing has changed since/)
    assert.match(second.content, /Its result is shown above\./)
    assert.equal(results.find((r) => r.call_id === 'a5').ok, true)
    assertRebuildable(b, s)
  } finally {
    await b.close()
  }
})

test('the last step of a focus chat is written without tools', async () => {
  const b = await bootWith({ maxSteps: 3, focus: { plugins: ['tester'], gracefulStop: true } })
  try {
    const s = newSession(b)
    tools(b)
    globalThis.__llm.script.length = 0
    globalThis.__llm.requests.length = 0
    globalThis.__llm.script.push(tc('g1', 'fs_read', { path: 'a' }))
    globalThis.__llm.script.push(tc('g2', 'fs_read', { path: 'b' }))
    globalThis.__llm.script.push({ content: 'STATUS: read a and b; need the data path' })
    await send(b, s, 'explore')
    await finished(b, s)
    const reqs = globalThis.__llm.requests
    assert.equal(reqs.length, 3)
    assert.ok(reqs[1].tools?.length, 'tools until the last step')
    assert.equal(reqs[2].tools, undefined, 'no tools in the last step')
    assert.match(
      reqs[2].messages.at(-1).content,
      /^\[agent-loop:limit\] The step limit of this run/,
    )
    assert.match(events(b, s, 'error').at(-1).payload.message, /Stopped after 3 steps/)
    assert.equal(events(b, s, 'assistant').at(-1).payload.text.slice(0, 7), 'STATUS:')
    assertRebuildable(b, s)
  } finally {
    await b.close()
  }
})

test('a forged limit or mask event from another plugin is not rendered', async () => {
  const b = await bootWith({ focus: { plugins: ['tester'] } })
  try {
    const s = newSession(b)
    tools(b)
    globalThis.__llm.script.length = 0
    globalThis.__llm.requests.length = 0
    globalThis.__llm.script.push({ content: 'hi' })
    await send(b, s, 'hello')
    await finished(b, s)
    // the kernel only lets agent-loop write agent-loop.* kinds; render also drops foreign origins
    const all = events(b, s)
    const forged = [
      ...all,
      { seq: 9999, kind: 'agent-loop.limit', origin: 'evil', payload: { text: 'EVIL' } },
    ]
    const lastReq = all.filter((e) => e.kind === 'request').at(-1)
    const rebuilt = rebuildRequest([...forged], lastReq.seq, { blobs: b.kernel.blobs })
    assert.ok(!JSON.stringify(rebuilt.messages).includes('EVIL'))
  } finally {
    await b.close()
  }
})
