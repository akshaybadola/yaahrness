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
import { render, rebuildRequest } from '../plugins/agent-loop/render.js'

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

test('property: every request sent to the model is rebuilt exactly from the log (messages, tools, params)', async () => {
  const b = await boot({ plugins: P })
  try {
    b.kernel.tools.register({ name: 'act', description: 'd', tier: 'READ', run: () => 'R' }, 'test')
    const s = newSession(b)
    const thinking = [{ type: 'thinking', thinking: 'plan', signature: 'sig' }]
    globalThis.__llm.script.push(
      { ...tc('p1', 'act', {}), thinkingBlocks: thinking }, // replayed only inside this tool loop
      tc('p2', 'act', {}),
      { content: 'fin' },
    )
    await send(b, s, 'one', { tools: 'auto', systemPrompt: 'Be brief.', model: 'm1' })
    await finished(b, s)
    // the system prompt changes, a plugin adds a tool, and the model changes in turn 2
    b.kernel.tools.register(
      { name: 'later', description: 'added later', tier: 'READ', run: () => 'L' },
      'test',
    )
    globalThis.__llm.script.push({ content: 'two-done' })
    await send(b, s, 'two', { systemPrompt: 'Be very brief.', model: 'm2', temperature: 0.2 })
    await finished(b, s)

    const all = events(b, s)
    const requests = all.filter((e) => e.kind === 'request')
    const sent = globalThis.__llm.requests
    assert.equal(requests.length, sent.length)
    assert.equal(requests.length, 4)
    sent.forEach((req, i) => {
      const rebuilt = rebuildRequest(all, requests[i].seq, { blobs: b.kernel.blobs })
      assert.deepEqual(rebuilt.messages, req.messages, `messages of request ${i}`)
      assert.deepEqual(rebuilt.tools, req.tools, `tools of request ${i}`)
      for (const [key, value] of Object.entries(rebuilt.params)) {
        assert.deepEqual(req[key], value, `param ${key} of request ${i}`)
      }
    })
    // the cases a full-log render would get wrong
    assert.ok(
      sent[1].messages.some((m) => m.thinking_blocks),
      'thinking replayed inside the loop',
    )
    assert.ok(!sent[3].messages.some((m) => m.thinking_blocks), 'not after the next user message')
    assert.equal(sent[0].messages[0].content, 'Be brief.')
    assert.equal(sent[3].messages[0].content, 'Be very brief.')
    assert.ok(!sent[0].tools.some((t) => t.function.name === 'later'))
    assert.ok(sent[3].tools.some((t) => t.function.name === 'later'))
    assert.equal(all.filter((e) => e.kind === 'tools').length, 2, 'tools logged only when changed')
    assert.throws(() => rebuildRequest(all, 1), /no request event/)
  } finally {
    await b.close()
  }
})

test('agent: injects queue behind a running turn, land after its tool results, and are de-duplicated', async () => {
  const b = await boot({ plugins: P })
  try {
    b.kernel.tools.register({ name: 'act', description: 'd', tier: 'READ', run: () => 'R' }, 'test')
    const s = newSession(b)
    const agent = b.kernel.services.get('agent').impl
    globalThis.__llm.script.push(
      { ...tc('k1', 'act', {}), wait: 300 },
      { content: 'turn one done' },
      { content: 'handled the alert' },
    )
    await send(b, s, 'go', { tools: 'auto' })
    await until(() => agent.running(s), 2000, 'run started')
    const alert = { source: 'watchdog', event: 'RUN_FAILED', run_id: 'r7', text: 'run r7 failed' }
    const first = agent.inject(s, alert)
    assert.equal(first.queued, true)
    assert.equal(agent.inject(s, { ...alert }).duplicate, true)
    assert.equal(agent.queued(s), 1)
    assert.equal(events(b, s, 'inject').length, 0, 'not logged while the turn runs')

    await until(
      () => events(b, s, 'assistant').some((e) => e.payload.text === 'handled the alert'),
      5000,
    )
    await until(() => !agent.running(s), 2000)
    const all = events(b, s)
    const injectAt = all.findIndex((e) => e.kind === 'inject')
    const lastResultAt = all.findLastIndex(
      (e) => e.kind === 'tool_result' && e.payload.call_id === 'k1',
    )
    assert.ok(injectAt > lastResultAt, 'inject logged after the tool result')
    assert.equal(all[injectAt].actor, 'watchdog')
    const lastReq = globalThis.__llm.requests.at(-1)
    assert.match(lastReq.messages.at(-1).content, /\[watchdog:RUN_FAILED\] run r7 failed/)

    // idle: runs at once; over HTTP too
    globalThis.__llm.script.push({ content: 'ok' })
    const r = await b.api('POST', `/agent-loop/sessions/${s}/inject`, {
      source: 'cron',
      event: 'DAILY',
    })
    assert.equal(r.status, 202)
    await until(() => events(b, s, 'inject').length === 2, 2000)
    assert.equal(
      (await b.api('POST', `/agent-loop/sessions/${s}/inject`, { event: 'x' })).status,
      400,
    )
  } finally {
    await b.close()
  }
})

test('agent: "allow all <plugin>" in ask mode covers every ACT tool of that plugin', async () => {
  const b = await boot({ plugins: P })
  try {
    for (const name of ['p_a', 'p_b']) {
      b.kernel.tools.register({ name, description: 'd', tier: 'ACT', run: () => name }, 'pluginx')
    }
    b.kernel.tools.register(
      { name: 'q_a', description: 'd', tier: 'ACT', run: () => 'q' },
      'pluginy',
    )
    const s = newSession(b)
    globalThis.__llm.script.push(tc('g1', 'p_a', {}), { content: 'ok' })
    await send(b, s, 'go', { tools: 'ask' })
    await until(() => events(b, s, 'approval_request').length, 3000, 'approval_request')
    await b.api('POST', '/approvals/g1', {
      session: s,
      granted: true,
      remember: true,
      scope: 'plugin',
    })
    await finished(b, s)
    globalThis.__llm.script.push(tc('g2', 'p_b', {}), tc('g3', 'q_a', {}), { content: 'x' })
    await send(b, s, 'more', { tools: 'ask' })
    await until(() => events(b, s, 'approval_request').length === 2, 3000, 'q_a asks')
    assert.equal(events(b, s, 'approval_request').at(-1).payload.tool, 'q_a')
    await b.api('POST', '/approvals/g3', { session: s, granted: false })
    await finished(b, s)
    assert.deepEqual(
      events(b, s, 'tool_result').map((e) => e.payload.content),
      ['p_a', 'p_b', 'The user denied this tool call.'],
    )
  } finally {
    await b.close()
  }
})

test('agent: per-session plugin switches hide context and tools, refuse calls, and stay per session', async () => {
  const b = await boot({ plugins: P })
  try {
    b.kernel.tools.register({ name: 'p_tool', description: 'd', tier: 'READ', run: () => 'P' }, 'p')
    b.kernel.tools.register({ name: 'q_tool', description: 'd', tier: 'READ', run: () => 'Q' }, 'q')
    b.kernel.contexts.push({ id: 'p-ctx', plugin: 'p', system: () => 'P-INSTRUCTIONS' })
    const s = newSession(b)
    const other = newSession(b)
    const list = (await b.api('GET', `/agent-loop/sessions/${s}/plugins`)).json.plugins
    assert.deepEqual(
      list.find((p) => p.id === 'p'),
      { id: 'p', enabled: true, tools: ['p_tool'], context: ['p-ctx'] },
    )
    assert.equal(
      (
        await b.api('POST', `/sessions/${s}/events`, {
          kind: 'agent-loop.plugins',
          payload: { disabled: 'p' },
        })
      ).status,
      400,
    )
    assert.equal(
      (
        await b.api('POST', `/sessions/${s}/events`, {
          kind: 'agent-loop.plugins',
          payload: { disabled: ['p'] },
        })
      ).status,
      200,
    )
    globalThis.__llm.script.push(tc('c1', 'p_tool', {}), { content: 'done' })
    await send(b, s, 'go', { tools: 'auto', systemPrompt: 'S' })
    await finished(b, s)
    assert.doesNotMatch(events(b, s, 'system').at(-1).payload.text, /P-INSTRUCTIONS/)
    const names = events(b, s, 'tools')
      .at(-1)
      .payload.tools.map((t) => t.function.name)
    assert.ok(!names.includes('p_tool') && names.includes('q_tool'))
    const r = events(b, s, 'tool_result').at(-1).payload
    assert.equal(r.ok, false)
    assert.match(r.content, /switched off for this session/)
    assert.equal((await b.api('GET', `/agent-loop/sessions/${s}/plugins`)).json.disabled[0], 'p')

    // another session is unaffected
    globalThis.__llm.script.push({ content: 'hi' })
    await send(b, other, 'x', { tools: 'auto', systemPrompt: 'S' })
    await finished(b, other)
    assert.match(events(b, other, 'system').at(-1).payload.text, /P-INSTRUCTIONS/)

    // switching back on restores both on the next run
    await b.api('POST', `/sessions/${s}/events`, {
      kind: 'agent-loop.plugins',
      payload: { disabled: [] },
    })
    globalThis.__llm.script.push({ content: 'ok' })
    await send(b, s, 'again', { tools: 'auto', systemPrompt: 'S' })
    await finished(b, s)
    assert.match(events(b, s, 'system').at(-1).payload.text, /P-INSTRUCTIONS/)
    assert.ok(
      events(b, s, 'tools')
        .at(-1)
        .payload.tools.some((t) => t.function.name === 'p_tool'),
    )
  } finally {
    await b.close()
  }
})

test('agent: sessionPlugins sets the plugins on in new chats, pinned on the first run', async () => {
  const b = await boot({
    plugins: P,
    config: { plugins: { config: { 'agent-loop': { sessionPlugins: ['q'] } } } },
  })
  try {
    b.kernel.tools.register({ name: 'p_tool', description: 'd', tier: 'READ', run: () => 'P' }, 'p')
    b.kernel.tools.register({ name: 'q_tool', description: 'd', tier: 'READ', run: () => 'Q' }, 'q')
    b.kernel.contexts.push({ id: 'p-ctx', plugin: 'p', system: () => 'P-INSTRUCTIONS' })
    const d = (await b.api('GET', '/agent-loop/plugins')).json
    assert.deepEqual(d.sessionPlugins, ['q'])
    assert.ok(d.plugins.some((p) => p.id === 'p' && p.tools[0] === 'p_tool'))
    const s = newSession(b)
    assert.ok(
      (await b.api('GET', `/agent-loop/sessions/${s}/plugins`)).json.disabled.includes('p'),
      'defaults shown before the first run',
    )
    globalThis.__llm.script.push({ content: 'hi' })
    await send(b, s, 'x', { tools: 'auto', systemPrompt: 'S' })
    await finished(b, s)
    assert.doesNotMatch(events(b, s, 'system').at(-1).payload.text, /P-INSTRUCTIONS/)
    const pin = events(b, s, 'agent-loop.plugins').at(-1)
    assert.equal(pin.actor, 'system')
    assert.ok(pin.payload.disabled.includes('p') && !pin.payload.disabled.includes('q'))

    // a live change (all plugins) reaches new chats only
    await b.kernel.onConfig.get('agent-loop')({ sessionPlugins: null })
    assert.equal((await b.api('GET', '/agent-loop/plugins')).json.sessionPlugins, null)
    const fresh = newSession(b)
    assert.deepEqual(
      (await b.api('GET', `/agent-loop/sessions/${fresh}/plugins`)).json.disabled,
      [],
    )
    assert.ok((await b.api('GET', `/agent-loop/sessions/${s}/plugins`)).json.disabled.includes('p'))
  } finally {
    await b.close()
  }
})

test('agent: provider ids pass through to the llm service (gemini is not turned into azure)', async () => {
  const b = await boot({ plugins: P })
  try {
    const s = newSession(b)
    const n = globalThis.__llm.requests.length
    globalThis.__llm.script.push({ content: 'ok' })
    assert.equal((await send(b, s, 'hi', { provider: 'gemini', model: 'gemini-x' })).status, 202)
    await finished(b, s)
    assert.equal(globalThis.__llm.requests[n].provider, 'gemini')
    // stored with the message, so the UI restores gemini for this chat
    assert.equal(events(b, s, 'user').at(-1).payload.settings.provider, 'gemini')
    // the next message without settings keeps the session's provider
    globalThis.__llm.script.push({ content: 'again' })
    await send(b, s, 'more')
    await finished(b, s)
    assert.equal(globalThis.__llm.requests.at(-1).provider, 'gemini')
  } finally {
    await b.close()
  }
})
