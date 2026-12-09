/**
 * agent-loop context size: compaction inside a long tool loop, hidden tool results (read_result),
 * dynamic tool definitions (tool index, load_tools, auto-load, eviction at compaction).
 *
 * Example:
 *   REPO=$PWD node --test tests/agent-context.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { boot, newSession, events, until } from './helpers.mjs'
import { rebuildRequest } from '../plugins/agent-loop/render.ts'

const P = ['fake-llm', 'agent-loop', 'approvals']

/** POST a user message to the agent loop (tools on, no approvals for READ tools). */
const send = (b, s, text) =>
  b.api('POST', `/agent-loop/sessions/${s}/message`, { text, settings: { tools: 'auto' } })

/** Wait until the agent has finished its run in a session. */
const finished = (b, s) =>
  until(
    async () => !(await b.api('GET', `/agent-loop/sessions/${s}/status`)).json.running,
    5000,
    'run to finish',
  )

/** A scripted model step that calls one tool. */
const tc = (id, name, args = {}) => ({
  toolCalls: [{ id, name, arguments: JSON.stringify(args) }],
})

/** Boot with agent-loop config. */
const bootWith = (agentConf) =>
  boot({ plugins: P, config: { plugins: { config: { 'agent-loop': agentConf } } } })

/** The last request the fake model got must equal what rebuildRequest makes of the log. */
function assertRebuildable(b, s) {
  const all = events(b, s)
  const lastReq = all.filter((e) => e.kind === 'request').at(-1)
  const rebuilt = rebuildRequest(all, lastReq.seq, { blobs: b.kernel.blobs })
  const sent = globalThis.__llm.requests.at(-1)
  assert.deepEqual(rebuilt.messages, sent.messages)
  assert.deepEqual(rebuilt.tools, sent.tools)
}

test('compact cuts inside one long tool loop; summary request has no tool roles', async () => {
  const b = await bootWith({ hideToolResults: { enabled: false } })
  try {
    const s = newSession(b)
    b.kernel.tools.register({ name: 'big', tier: 'READ', run: () => 'x'.repeat(3000) }, 'tester')
    globalThis.__llm.script.length = 0
    globalThis.__llm.requests.length = 0
    for (let i = 0; i < 12; i += 1) {
      globalThis.__llm.script.push(tc(`c${i}`, 'big'))
    }
    globalThis.__llm.script.push({ content: 'all done' })
    await send(b, s, 'one message, many tool rounds')
    await finished(b, s)

    // old behaviour: the only user/inject boundary is the first event -> skipped
    globalThis.__llm.script.push((req) => {
      assert.equal(req.tools, undefined, 'summary call sends no tools')
      assert.ok(!req.messages.some((m) => m.role === 'tool' || m.tool_calls), 'flat history')
      assert.ok(req.messages.some((m) => /\[tool call big\(/.test(m.content)))
      return { content: 'SUMMARY of rounds' }
    })
    const r = await b.api('POST', `/agent-loop/sessions/${s}/compact`, { keep: 6 })
    assert.equal(r.status, 200)
    assert.ok(r.json.upto > 0, JSON.stringify(r.json))
    assert.ok(r.json.after < r.json.before, 'context shrank')

    globalThis.__llm.script.push({ content: 'next' })
    await send(b, s, 'continue')
    await finished(b, s)
    const sent = globalThis.__llm.requests.at(-1)
    assert.match(sent.messages[0].content, /summary of the earlier conversation/)
    assert.ok(sent.messages.filter((m) => m.role === 'tool').length < 12)
    // every tool message still answers a call in the same request
    const ids = new Set(sent.messages.flatMap((m) => (m.tool_calls || []).map((c) => c.id)))
    for (const m of sent.messages.filter((x) => x.role === 'tool')) {
      assert.ok(ids.has(m.tool_call_id), `orphan result ${m.tool_call_id}`)
    }
    assertRebuildable(b, s)
  } finally {
    await b.close()
  }
})

test('old tool results are hidden in batches; read_result shows them; rebuildable', async () => {
  const b = await bootWith({ hideToolResults: { triggerChars: 5000, keepChars: 2500 } })
  try {
    const s = newSession(b)
    let n = 0
    b.kernel.tools.register(
      { name: 'dump', tier: 'READ', run: () => `RESULT-${n++}-` + 'y'.repeat(1000) },
      'tester',
    )
    globalThis.__llm.script.length = 0
    globalThis.__llm.requests.length = 0
    for (let i = 0; i < 10; i += 1) {
      globalThis.__llm.script.push(tc(`d${i}`, 'dump'))
    }
    globalThis.__llm.script.push(tc('r1', 'read_result', { call_id: 'd0' }))
    globalThis.__llm.script.push({ content: 'ok' })
    await send(b, s, 'dump a lot')
    await finished(b, s)

    const masks = events(b, s, 'agent-loop.mask')
    assert.ok(masks.length >= 1 && masks.length < 5, `batched: ${masks.length} moves`)
    const last = globalThis.__llm.requests.at(-1)
    const tools = last.messages.filter((m) => m.role === 'tool')
    assert.ok(tools.some((m) => /^\[hidden: result of dump\(\{\}\), 10\d\d chars/.test(m.content)))
    assert.ok(tools.at(-1).content.startsWith('RESULT-0-'), 'read_result returned d0 in full')
    assert.ok(last.tools.some((t) => t.function.name === 'read_result'))
    // between two mask moves each request extends the previous one (cache-friendly)
    const reqs = globalThis.__llm.requests
    const log = events(b, s)
    const reqSeqs = log.filter((e) => e.kind === 'request').map((e) => e.seq)
    let stablePairs = 0
    for (let i = 1; i < reqs.length; i += 1) {
      const moved = masks.some((m) => m.seq > reqSeqs[i - 1] && m.seq < reqSeqs[i])
      if (!moved) {
        const a = reqs[i - 1].messages
        assert.deepEqual(reqs[i].messages.slice(0, a.length), a, `request ${i} extends ${i - 1}`)
        stablePairs += 1
      }
    }
    assert.ok(stablePairs >= reqs.length - 1 - masks.length && stablePairs > 0)
    assertRebuildable(b, s)
    const ctx = await b.api('GET', `/agent-loop/sessions/${s}/context`)
    assert.ok(ctx.json.hidden > 0 && ctx.json.hiddenUpto != null)
  } finally {
    await b.close()
  }
})

test('dynamic tools: index in system, load_tools, auto-load, eviction at compaction', async () => {
  const b = await bootWith({
    hideToolResults: { enabled: false },
    dynamicTools: { enabled: true, groups: { ga: 'alpha things' } },
  })
  try {
    const s = newSession(b)
    const reg = (name, owner, d) =>
      b.kernel.tools.register({ name, description: d, tier: 'READ', run: () => name }, owner)
    reg('ga_one', 'ga', 'First alpha tool. More details here.')
    reg('ga_two', 'ga', 'Second alpha tool.')
    reg('gb_one', 'gb', 'Beta tool.')
    globalThis.__llm.script.length = 0
    globalThis.__llm.requests.length = 0
    globalThis.__llm.script.push(tc('l1', 'load_tools', { groups: ['ga'] }))
    globalThis.__llm.script.push(tc('u1', 'ga_one'))
    globalThis.__llm.script.push(tc('u2', 'gb_one')) // not loaded: auto-loaded, still runs
    globalThis.__llm.script.push({ content: 'done' })
    await send(b, s, 'use alpha')
    await finished(b, s)

    const reqs = globalThis.__llm.requests
    const names = (r) => (r.tools || []).map((t) => t.function.name).sort()
    assert.deepEqual(names(reqs[0]), ['load_tools', 'read_result'])
    assert.match(reqs[0].messages[0].content, /### ga \(2 tools\): alpha things/)
    assert.match(reqs[0].messages[0].content, /- ga_one: First alpha tool\./)
    assert.doesNotMatch(reqs[0].messages[0].content, /More details/)
    assert.deepEqual(names(reqs[1]), ['ga_one', 'ga_two', 'load_tools', 'read_result'])
    assert.deepEqual(names(reqs[3]), ['ga_one', 'ga_two', 'gb_one', 'load_tools', 'read_result'])
    assert.equal(
      events(b, s, 'tool_result').find((e) => e.payload.call_id === 'u2').payload.ok,
      true,
    )
    assert.equal(reqs[0].messages[0].content, reqs[3].messages[0].content, 'system unchanged')
    assertRebuildable(b, s)

    // a later turn uses only gb; a compaction then drops ga (unused since the last compaction)
    globalThis.__llm.script.push((req) => ({ content: 'S1' }))
    await b.api('POST', `/agent-loop/sessions/${s}/compact`, { keep: 2 })
    globalThis.__llm.script.push(tc('u3', 'gb_one'), { content: 'ok' })
    await send(b, s, 'beta again')
    await finished(b, s)
    globalThis.__llm.script.push(() => ({ content: 'S2' }))
    const r = await b.api('POST', `/agent-loop/sessions/${s}/compact`, { keep: 2 })
    assert.ok(r.json.upto, JSON.stringify(r.json))
    const state = events(b, s, 'agent-loop.tools').at(-1).payload
    assert.deepEqual(state.groups, ['gb'])
    assert.equal(state.evicted, true)
  } finally {
    await b.close()
  }
})

test('truncated results say how to read the rest; read_result pages from the blob', async () => {
  const b = await bootWith({ hideToolResults: { enabled: false } })
  try {
    const s = newSession(b)
    const text = 'A'.repeat(16000) + 'B'.repeat(5000)
    b.kernel.tools.register({ name: 'huge', tier: 'READ', run: () => text }, 'tester')
    globalThis.__llm.script.length = 0
    globalThis.__llm.requests.length = 0
    globalThis.__llm.script.push(tc('h1', 'huge'))
    globalThis.__llm.script.push(tc('h2', 'read_result', { call_id: 'h1', offset: 16000 }))
    globalThis.__llm.script.push({ content: 'ok' })
    await send(b, s, 'big output')
    await finished(b, s)
    const req = globalThis.__llm.requests.at(-1)
    assert.ok(
      req.tools.some((t) => t.function.name === 'read_result'),
      'offered with hiding off',
    )
    const [first, page] = req.messages.filter((m) => m.role === 'tool').map((m) => m.content)
    assert.match(
      first,
      /…\[truncated; 5000 more characters\. read_result \{"call_id":"h1","offset":16000\} shows the rest\]$/,
    )
    assert.equal(page, 'B'.repeat(5000))
    assertRebuildable(b, s)
  } finally {
    await b.close()
  }
})
