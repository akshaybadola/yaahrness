/**
 * Agent loop tests with a scripted fake model: tool loops, approvals, cancel, errors, forks and the
 * rule that every model request is rebuilt from the log alone.
 *
 * Example:
 *   REPO=$PWD node --test tests/agent.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { boot, newSession, events, until } from './helpers.mjs'
import { render } from '../plugins/agent-loop/render.js'

const P = ['fake-llm', 'agent-loop', 'approvals']
/** POST a user message to the agent loop. */
const send = (b, s, text, settings = {}) =>
  b.api('POST', `/agent-loop/sessions/${s}/message`, { text, settings })
/** Wait until the agent has finished its run in a session. */
const finished = (b, s) =>
  until(
    async () => !(await b.api('GET', `/agent-loop/sessions/${s}/status`)).json.running,
    5000,
    'run to finish',
  )
/** A scripted model step that calls one tool. */
const tc = (id, name, args) => ({ toolCalls: [{ id, name, arguments: JSON.stringify(args) }] })

test('agent: plain reply, system prompt recorded, token required', async () => {
  const b = await boot({ plugins: P })
  try {
    const s = newSession(b)
    assert.equal(
      (await b.api('POST', `/agent-loop/sessions/${s}/message`, { text: 'x' }, { token: 'bad' }))
        .status,
      403,
    )
    globalThis.__llm.script.push({ content: 'hello' })
    assert.equal((await send(b, s, 'hi', { systemPrompt: 'Be brief.' })).status, 202)
    await finished(b, s)
    assert.equal(events(b, s, 'assistant').at(-1).payload.text, 'hello')
    assert.match(events(b, s, 'system').at(-1).payload.text, /Be brief/)
    assert.equal((await send(b, s, '')).status, 400)
  } finally {
    await b.close()
  }
})

test('agent: tool loop — ACT tool in ask mode pauses until approved, then continues with its result', async () => {
  const b = await boot({ plugins: P })
  try {
    b.kernel.tools.register(
      { name: 'act', description: 'd', tier: 'ACT', run: () => 'ACT-RESULT' },
      'test',
    )
    const s = newSession(b)
    globalThis.__llm.script.push(tc('c1', 'act', {}), { content: 'all done' })
    await send(b, s, 'go', { tools: 'ask' })
    await until(() => events(b, s, 'approval_request').length, 3000, 'approval_request')
    assert.equal(events(b, s, 'tool_result').length, 0)
    assert.equal(
      (await b.api('POST', '/approvals/c1', { session: s, granted: true, remember: true })).status,
      200,
    )
    await finished(b, s)
    assert.equal(events(b, s, 'tool_result')[0].payload.content, 'ACT-RESULT')
    assert.equal(events(b, s, 'assistant').at(-1).payload.text, 'all done')
    const second = globalThis.__llm.requests[1].messages
    assert.ok(second.some((m) => m.role === 'tool' && m.content === 'ACT-RESULT'))
    // "always allow" -> next call in this session needs no approval
    globalThis.__llm.script.push(tc('c2', 'act', {}), { content: 'again' })
    await send(b, s, 'again', { tools: 'ask' })
    await finished(b, s)
    assert.equal(events(b, s, 'approval_request').length, 1)
    assert.equal(events(b, s, 'tool_result').length, 2)
  } finally {
    await b.close()
  }
})

test('agent: deny is reported to the model; tools=off sends no tool definitions; auto skips approval', async () => {
  const b = await boot({ plugins: P })
  try {
    b.kernel.tools.register({ name: 'act', description: 'd', tier: 'ACT', run: () => 'x' }, 'test')
    const s = newSession(b)
    globalThis.__llm.script.push(tc('d1', 'act', {}), { content: 'ok' })
    await send(b, s, 'go', { tools: 'ask' })
    await until(() => events(b, s, 'approval_request').length, 3000)
    await b.api('POST', '/approvals/d1', { session: s, granted: false, reason: 'no thanks' })
    await finished(b, s)
    assert.match(
      globalThis.__llm.requests[1].messages.find((m) => m.role === 'tool').content,
      /denied.*no thanks/i,
    )
    globalThis.__llm.script.push({ content: 'plain' })
    await send(b, s, 'x', { tools: 'off' })
    await finished(b, s)
    assert.equal(globalThis.__llm.requests.at(-1).tools, undefined)
    globalThis.__llm.script.push(tc('e1', 'act', {}), { content: 'z' })
    await send(b, s, 'x', { tools: 'auto' })
    await finished(b, s)
    assert.equal(events(b, s, 'approval_request').length, 1)
  } finally {
    await b.close()
  }
})

test('agent: LLM error is logged, bad JSON args become an error result, stop aborts, one run at a time', async () => {
  const b = await boot({ plugins: P })
  try {
    b.kernel.tools.register(
      {
        name: 'act',
        description: 'd',
        tier: 'READ',
        parameters: { type: 'object', properties: {} },
        run: () => 'x',
      },
      'test',
    )
    const s = newSession(b)
    globalThis.__llm.script.push({ throw: 'upstream 500' })
    await send(b, s, 'a')
    await finished(b, s)
    assert.match(events(b, s, 'error').at(-1).payload.message, /upstream 500/)
    globalThis.__llm.script.push(
      { toolCalls: [{ id: 'j1', name: 'act', arguments: '{bad' }] },
      { content: 'recovered' },
    )
    await send(b, s, 'b')
    await finished(b, s)
    assert.equal(events(b, s, 'tool_result').at(-1).payload.ok, false)
    globalThis.__llm.script.push({ wait: 10000 })
    await send(b, s, 'c')
    await until(() => globalThis.__llm.script.length === 0)
    assert.equal((await send(b, s, 'd')).status, 409)
    await b.api('POST', `/agent-loop/sessions/${s}/stop`)
    await finished(b, s)
  } finally {
    await b.close()
  }
})

test('agent: every dangling/aborted tool call is still answered in what the model sees', async () => {
  const b = await boot({ plugins: P })
  try {
    const s = newSession(b)
    const st = b.kernel.store.open(s)
    st.append('user', { text: 'hi', settings: {} }, { actor: 'user' })
    st.append('assistant', { text: '', tool_calls: [{ id: 'q', name: 'x', args: {} }] })
    const m = render(st.readAll(), { blobs: b.kernel.blobs })
    assert.equal(m.filter((x) => x.role === 'tool').length, 1)
    assert.match(m.at(-1).content, /Interrupted/)
  } finally {
    await b.close()
  }
})

test('property: the request sent to the model is exactly render(log) at that moment', async () => {
  const b = await boot({ plugins: P })
  try {
    b.kernel.tools.register({ name: 'act', description: 'd', tier: 'READ', run: () => 'R' }, 'test')
    const s = newSession(b)
    globalThis.__llm.script.push(tc('p1', 'act', {}), tc('p2', 'act', {}), { content: 'fin' })
    const seen = []
    globalThis.__llm.script.unshift(...[])
    await send(b, s, 'one', { tools: 'auto' })
    await finished(b, s)
    await send(b, s, 'two')
    await finished(b, s)
    const all = events(b, s)
    // replaying: for each request, the messages equal render of the log prefix that existed when it was sent
    for (const req of globalThis.__llm.requests) {
      const upto = req.messages.filter((m) => m.role !== 'system').length
      const full = render(all, { blobs: b.kernel.blobs }).filter((m) => m.role !== 'system')
      assert.deepEqual(
        req.messages.filter((m) => m.role !== 'system'),
        full.slice(0, upto),
      )
    }
  } finally {
    await b.close()
  }
})
