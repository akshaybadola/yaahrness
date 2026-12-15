/**
 * Toolsets: what plugins declare (manifest `toolsets`, tools and context blocks tagged with one),
 * the kernel's checks, and what agent-loop shows the model in a chat (per-chat toolset switches,
 * refusals, dynamic tool groups). Modes are tested in agent-modes.test.mjs.
 *
 * Example:
 *   REPO=$PWD node --test tests/agent-toolsets.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { boot, newSession, events, until } from './helpers.mjs'
import { cleanModes, cleanToolsets, isToolsetRef } from '../kernel/toolsets.ts'
import { OPEN_VIEW, blockOffered, groupOf, toolOffered } from '../plugins/agent-loop/modes.ts'

const P = ['fake-llm', 'agent-loop', 'approvals', 'toolset-py']

/** POST a user message (tools on). */
const send = (b, s, text, settings = {}) =>
  b.api('POST', `/agent-loop/sessions/${s}/message`, {
    text,
    settings: { tools: 'auto', ...settings },
  })
/** Wait until the run is over. */
const finished = (b, s) =>
  until(
    async () => !(await b.api('GET', `/agent-loop/sessions/${s}/status`)).json.running,
    8000,
    'run to finish',
  )
/** A scripted model step that calls one tool. */
const tc = (id, name, args = {}) => ({ toolCalls: [{ id, name, arguments: JSON.stringify(args) }] })
/** Post a user event to a session. */
const post = (b, s, kind, payload) => b.api('POST', `/sessions/${s}/events`, { kind, payload })
/** Names of the tools of the last request the fake model got. */
const toolNames = () =>
  (globalThis.__llm.requests.at(-1).tools || []).map((t) => t.function.name).sort()
/** The system prompt of the last request. */
const system = () => globalThis.__llm.requests.at(-1).messages[0].content

test('cleanToolsets keeps valid ids and says what it dropped', () => {
  const r = cleanToolsets({ search: 'find papers', 'Bad Id': 'x', ok2: 5, graph: 'a\nb\u0000c' })
  assert.deepEqual(r.toolsets, { search: 'find papers', graph: 'a b c' })
  assert.equal(r.problems.length, 2)
  assert.deepEqual(cleanToolsets(undefined), { toolsets: {}, problems: [] })
  assert.equal(cleanToolsets(['x']).problems.length, 1)
  assert.equal(Object.keys(cleanToolsets({ [`a`.repeat(33)]: 'x' }).toolsets).length, 0)
  const long = cleanToolsets({ a: 'x'.repeat(500) }).toolsets.a
  assert.equal(long.length, 200)
})

test('cleanModes: operator modes are open, a plugin suggestion may only narrow its own toolsets', () => {
  const def = { when: 'find', toolsets: ['d.search', 'd'], off: ['code-exec'], playbook: 'd.pb' }
  assert.deepEqual(cleanModes({ search: def }).modes.search, {
    when: 'find',
    toolsets: ['d.search', 'd'],
    off: ['code-exec'],
    playbook: 'd.pb',
  })
  const own = cleanModes(
    {
      ok: { when: 'w', toolsets: ['base', 'd.find', 'd'], playbook: 'pb' },
      offs: { when: 'w', toolsets: ['base'], off: ['guard'] },
      foreign: { when: 'w', toolsets: ['other.x'] },
      foreignPb: { when: 'w', toolsets: ['base'], playbook: 'other.pb' },
      'Bad Id': { when: 'w' },
      nowhen: { toolsets: ['base'] },
      shape: { when: 'w', toolsets: 'base' },
    },
    'd',
  )
  assert.deepEqual(Object.keys(own.modes), ['ok'])
  assert.deepEqual(own.modes.ok.toolsets, ['d.base', 'd.find', 'd'])
  assert.equal(own.modes.ok.playbook, 'd.pb')
  assert.equal(own.problems.length, 6)
  assert.equal(cleanModes([]).problems.length, 1)
  assert.ok(
    isToolsetRef('d') && isToolsetRef('d.x') && !isToolsetRef('d.x.y') && !isToolsetRef('D.x'),
  )
})

test('toolOffered / blockOffered: switches, and a mode only narrows', () => {
  const view = (extra = {}) => ({ ...OPEN_VIEW, ...extra })
  const t = (owner, toolset) => ({ owner, toolset })
  assert.equal(toolOffered(t('d', 'x'), OPEN_VIEW), true)
  assert.equal(toolOffered(t('d'), view({ disabledPlugins: new Set(['d']) })), false)
  assert.equal(toolOffered(t('d', 'x'), view({ disabledToolsets: new Set(['d.x']) })), false)
  assert.equal(toolOffered(t('d', 'y'), view({ disabledToolsets: new Set(['d.x']) })), true)
  const mode = { when: 'w', toolsets: ['d.x'], off: ['e'], playbook: 'd.pb' }
  assert.equal(toolOffered(t('d', 'x'), view({ mode })), true)
  assert.equal(
    toolOffered(t('d', 'y'), view({ mode })),
    false,
    'a named plugin keeps only the listed toolsets',
  )
  assert.equal(
    toolOffered(t('d'), view({ mode })),
    false,
    'no toolset: only a bare plugin entry keeps it',
  )
  assert.equal(toolOffered(t('f', 'z'), view({ mode })), true, 'unmentioned plugins are untouched')
  assert.equal(toolOffered(t('e'), view({ mode })), false, 'off')
  const whole = { when: 'w', toolsets: ['d'], off: [] }
  assert.equal(toolOffered(t('d'), view({ mode: whole })), true)
  assert.equal(toolOffered(t('d', 'y'), view({ mode: whole })), true)
  // a mode never turns on what the user switched off
  assert.equal(toolOffered(t('d', 'x'), view({ mode, disabledToolsets: new Set(['d.x']) })), false)
  assert.equal(toolOffered(t('d', 'x'), view({ mode, disabledPlugins: new Set(['d']) })), false)

  const b = (x) => blockOffered({ plugin: 'd', ...x }, view({ mode }))
  assert.equal(b({}), true, "a plugin's general block stays while the plugin is on")
  assert.equal(blockOffered({ plugin: 'e' }, view({ mode })), false, 'off')
  assert.equal(b({ toolset: 'x' }), true)
  assert.equal(b({ toolset: 'y' }), false)
  assert.equal(b({ playbook: 'pb' }), true)
  assert.equal(b({ playbook: 'other' }), false)
  assert.equal(
    blockOffered({ plugin: 'd', playbook: 'pb' }, OPEN_VIEW),
    false,
    'no mode, no playbook',
  )
  assert.equal(blockOffered({ plugin: 'e', toolset: 'q' }, view({ mode })), false)
  assert.equal(groupOf({ owner: 'd', toolset: 'x' }), 'd.x')
  assert.equal(groupOf({ owner: 'd' }), 'd')
  assert.equal(groupOf({ plugin: 'd', toolset: 'x' }), 'd.x')
})

test('process plugin: toolsets, tagged tools and blocks arrive; bad entries are dropped', async () => {
  const b = await boot({ plugins: ['toolset-py'] })
  try {
    const m = b.kernel.plugins.get('toolset-py').manifest
    assert.deepEqual(m.toolsets, {
      base: 'always useful',
      find: 'searching',
      deep: 'slow, specialised',
    })
    assert.deepEqual(
      Object.keys(m.modes),
      ['finder'],
      'the suggestion that turns a plugin off is dropped',
    )
    const tools = Object.fromEntries(
      b.kernel.tools
        .list()
        .filter((t) => t.name.startsWith('tsp_'))
        .map((t) => [t.name, t.toolset]),
    )
    assert.deepEqual(tools, {
      tsp_base: 'base',
      tsp_find: 'find',
      tsp_deep: 'deep',
      tsp_loose: undefined,
    })
    const sets = b.kernel
      .api('probe', { manifest: { capabilities: { inspect: ['tools'] } } })
      .tools.toolsets()
    assert.deepEqual(
      sets.map((t) => `${t.plugin}.${t.id}`),
      ['toolset-py.base', 'toolset-py.find', 'toolset-py.deep'],
    )
    const s = newSession(b)
    const blocks = await b.kernel.collectContext(s)
    const byId = Object.fromEntries(blocks.map((x) => [x.id, x]))
    assert.equal(byId['tsp-find'].toolset, 'find')
    assert.equal(byId['tsp-howto'].playbook, 'howto')
    assert.equal(byId['tsp-intro'].toolset, undefined)
  } finally {
    await b.close()
  }
})

test('kernel: a tool or block names only a toolset its plugin declares', async () => {
  const b = await boot({ plugins: [] })
  try {
    const k = b.kernel.api('decl', {
      manifest: {
        id: 'decl',
        toolsets: { one: 'the first' },
        capabilities: { tools: { register: ['decl_*'] }, context: true },
      },
    })
    k.tools.register({ name: 'decl_ok', toolset: 'one', run: () => 'x' })
    k.tools.register({ name: 'decl_plain', run: () => 'x' })
    assert.throws(
      () => k.tools.register({ name: 'decl_no', toolset: 'two', run: () => 'x' }),
      /not declared/,
    )
    assert.throws(
      () => k.tools.register({ name: 'decl_bad', toolset: 'Bad Id', run: () => 'x' }),
      /lower case/,
    )
    k.context.add({ id: 'decl-ctx', toolset: 'one', system: () => 'c' })
    assert.throws(
      () => k.context.add({ id: 'decl-ctx2', toolset: 'two', system: () => 'c' }),
      /not declared/,
    )
    assert.throws(
      () => k.context.add({ id: 'decl-ctx3', playbook: 'No Way', system: () => 'c' }),
      /lower case/,
    )
    // the registry itself checks the id shape, whoever calls it
    assert.throws(
      () => b.kernel.tools.register({ name: 'raw_bad', toolset: 'A B', run: () => 'x' }, 'raw'),
      /toolset must be/,
    )
    assert.equal(b.kernel.tools.list().find((t) => t.name === 'decl_ok').toolset, 'one')
    assert.equal('toolset' in b.kernel.tools.list().find((t) => t.name === 'decl_plain'), false)
  } finally {
    await b.close()
  }
})

test('kernel: a playbook block longer than the cap is cut', async () => {
  const b = await boot({ plugins: [] })
  try {
    const k = b.kernel.api('pbk', { manifest: { id: 'pbk', capabilities: { context: true } } })
    k.context.add({ id: 'pb-long', playbook: 'long', system: () => 'x'.repeat(9000) })
    k.context.add({ id: 'plain-long', system: () => 'y'.repeat(9000) })
    const blocks = await b.kernel.collectContext(newSession(b))
    assert.equal(blocks.find((x) => x.id === 'pb-long').text.length, 8000)
    assert.equal(blocks.find((x) => x.id === 'plain-long').text.length, 9000)
  } finally {
    await b.close()
  }
})

test('agent: a switched-off toolset leaves tools and its context block, and refuses calls', async () => {
  const b = await boot({ plugins: P })
  try {
    const s = newSession(b)
    const other = newSession(b)
    const list = (await b.api('GET', `/agent-loop/sessions/${s}/plugins`)).json
    const tsp = list.plugins.find((p) => p.id === 'toolset-py')
    assert.deepEqual(
      tsp.toolsets.map((t) => [t.id, t.enabled, t.tools]),
      [
        ['base', true, ['tsp_base']],
        ['find', true, ['tsp_find']],
        ['deep', true, ['tsp_deep']],
      ],
    )
    assert.deepEqual(list.disabledToolsets, [])

    // validator
    for (const bad of [
      { disabled: [], disabledToolsets: 'toolset-py.deep' },
      { disabled: [], disabledToolsets: ['deep'] },
      { disabled: [], disabledToolsets: ['Toolset-Py.deep'] },
      { disabled: [], disabledToolsets: ['agent-loop.x'] },
      { disabled: [], disabledToolsets: [5] },
      { disabled: [], extra: 1 },
    ]) {
      assert.equal((await post(b, s, 'agent-loop.plugins', bad)).status, 400, JSON.stringify(bad))
    }
    assert.equal(
      (
        await post(b, s, 'agent-loop.plugins', {
          disabled: [],
          disabledToolsets: ['toolset-py.deep'],
        })
      ).status,
      200,
    )
    globalThis.__llm.script.push(tc('c1', 'tsp_deep'), tc('c2', 'tsp_find'), { content: 'done' })
    await send(b, s, 'go')
    await finished(b, s)
    assert.ok(!toolNames().includes('tsp_deep'))
    assert.ok(
      toolNames().includes('tsp_find') &&
        toolNames().includes('tsp_base') &&
        toolNames().includes('tsp_loose'),
    )
    assert.doesNotMatch(system(), /TSP-DEEP-HELP/)
    assert.match(system(), /TSP-FIND-HELP/)
    assert.match(system(), /TSP-INTRO/)
    assert.doesNotMatch(system(), /TSP-HOWTO-PLAYBOOK/, 'a playbook needs a mode')
    const results = events(b, s, 'tool_result')
    const r1 = results.find((e) => e.payload.call_id === 'c1').payload
    assert.equal(r1.ok, false)
    assert.match(r1.content, /toolset "toolset-py\.deep" is switched off for this session/)
    assert.equal(results.find((e) => e.payload.call_id === 'c2').payload.ok, true)
    const after = (await b.api('GET', `/agent-loop/sessions/${s}/plugins`)).json
    assert.deepEqual(after.disabledToolsets, ['toolset-py.deep'])
    assert.equal(after.plugins.find((p) => p.id === 'toolset-py').toolsets[2].enabled, false)

    // another chat is unaffected
    globalThis.__llm.script.push({ content: 'hi' })
    await send(b, other, 'x')
    await finished(b, other)
    assert.ok(toolNames().includes('tsp_deep'))
    assert.match(system(), /TSP-DEEP-HELP/)

    // switching the plugin off still wins; the toolset switch stays in the event
    await post(b, s, 'agent-loop.plugins', { disabled: ['toolset-py'], disabledToolsets: [] })
    globalThis.__llm.script.push({ content: 'ok' })
    await send(b, s, 'again')
    await finished(b, s)
    assert.ok(!toolNames().some((n) => n.startsWith('tsp_')))
    assert.doesNotMatch(system(), /TSP-/)

    // an event without disabledToolsets (an older UI) switches every toolset on again
    await post(b, s, 'agent-loop.plugins', { disabled: [] })
    globalThis.__llm.script.push({ content: 'ok' })
    await send(b, s, 'third')
    await finished(b, s)
    assert.ok(toolNames().includes('tsp_deep'))
  } finally {
    await b.close()
  }
})

test('agent: dynamic tools group by toolset; a plugin id loads all its groups', async () => {
  const b = await boot({
    plugins: P,
    config: {
      plugins: {
        config: { 'agent-loop': { dynamicTools: { enabled: true, core: ['toolset-py.base'] } } },
      },
    },
  })
  try {
    const s = newSession(b)
    globalThis.__llm.script.push(
      tc('l1', 'load_tools', { groups: ['toolset-py.find'] }),
      tc('l2', 'load_tools', { groups: ['toolset-py'] }),
      tc('l3', 'load_tools', { groups: ['nope'] }),
      { content: 'done' },
    )
    await send(b, s, 'go')
    await finished(b, s)
    const reqs = globalThis.__llm.requests
    const names = (r) => (r.tools || []).map((t) => t.function.name).sort()
    assert.match(reqs[0].messages[0].content, /### toolset-py\.base \(1 tools\): always useful/)
    assert.match(reqs[0].messages[0].content, /### toolset-py\.deep \(1 tools\): slow, specialised/)
    assert.match(
      reqs[0].messages[0].content,
      /### toolset-py \(1 tools\)/,
      'tools without a toolset keep the plugin as group',
    )
    assert.deepEqual(
      names(reqs[0]).filter((n) => n.startsWith('tsp_')),
      ['tsp_base'],
      'core toolset',
    )
    assert.deepEqual(
      names(reqs[1]).filter((n) => n.startsWith('tsp_')),
      ['tsp_base', 'tsp_find'],
    )
    assert.deepEqual(
      names(reqs[2]).filter((n) => n.startsWith('tsp_')),
      ['tsp_base', 'tsp_deep', 'tsp_find', 'tsp_loose'],
    )
    const last = events(b, s, 'tool_result').find((e) => e.payload.call_id === 'l3').payload
    assert.equal(last.ok, false)
    assert.match(last.content, /Unknown: nope/)
    assert.deepEqual(events(b, s, 'agent-loop.tools').at(-1).payload.groups, [
      'toolset-py',
      'toolset-py.deep',
      'toolset-py.find',
    ])
  } finally {
    await b.close()
  }
})
