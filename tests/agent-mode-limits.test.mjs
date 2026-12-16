/**
 * Mode limits: `tiers` (read-only modes) and `callBudget` (tool calls per user message, then only
 * ask_user), set by a plugin's suggestion, `modes.defs` or `modes.budgets`.
 *
 * Example:
 *   REPO=$PWD node --test tests/agent-mode-limits.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { boot, newSession, events, until } from './helpers.mjs'
import { cleanModes } from '../kernel/toolsets.ts'
import { modeLine, modeTable, toolOffered } from '../plugins/agent-loop/modes.ts'
import { rebuildRequest } from '../plugins/agent-loop/render.ts'

const P = ['fake-llm', 'agent-loop', 'approvals']

/** Boot with a mode table. */
const bootModes = (modes) =>
  boot({
    plugins: P,
    config: {
      plugins: {
        config: {
          'agent-loop': { modes: { router: { enabled: false }, ...modes } },
          approvals: { alwaysAllow: ['touch'] },
        },
      },
    },
  })
/** POST a user message (tools on). */
const send = (b, s, text) =>
  b.api('POST', `/agent-loop/sessions/${s}/message`, { text, settings: { tools: 'auto' } })
/** Wait until the run is over. */
const finished = (b, s) =>
  until(
    async () => !(await b.api('GET', `/agent-loop/sessions/${s}/status`)).json.running,
    8000,
    'run to finish',
  )
/** A scripted model step that calls one tool. */
const tc = (id, name, args = {}) => ({ toolCalls: [{ id, name, arguments: JSON.stringify(args) }] })
/** Tool names of the last request the fake model got. */
const toolNames = () =>
  (globalThis.__llm.requests.at(-1).tools || []).map((t) => t.function.name).sort()

/** Register READ tools peek and ask_user, and ACT tool touch, as plugin "tester". */
function tools(b) {
  const ran = []
  for (const name of ['peek', 'ask_user']) {
    b.kernel.tools.register({ name, tier: 'READ', run: () => (ran.push(name), 'ok') }, 'tester')
  }
  b.kernel.tools.register(
    { name: 'touch', tier: 'ACT', run: () => (ran.push('touch'), 'ok') },
    'tester',
  )
  return ran
}

test('cleanModes: tiers and callBudget are validated and allowed in plugin suggestions', () => {
  const ok = cleanModes({ a: { when: 'w', tiers: ['READ', 'READ'], callBudget: 12 } }, 'p')
  assert.deepEqual(ok.problems, [])
  assert.deepEqual(ok.modes.a.tiers, ['READ'])
  assert.equal(ok.modes.a.callBudget, 12)
  for (const bad of [
    { tiers: [] },
    { tiers: ['WRITE'] },
    { tiers: 'READ' },
    { callBudget: 0 },
    { callBudget: 201 },
    { callBudget: 1.5 },
  ]) {
    const r = cleanModes({ a: { when: 'w', ...bad } }, 'p')
    assert.deepEqual(Object.keys(r.modes), [], JSON.stringify(bad))
    assert.equal(r.problems.length, 1, JSON.stringify(bad))
  }
})

test('modes.budgets overrides a suggestion without copying it; null removes; bad entries are reported', () => {
  const manifests = [
    { id: 'p', modes: { orient: { when: 'w', callBudget: 12 }, plain: { when: 'w' } } },
  ]
  const t = modeTable({ default: 'plain', budgets: { orient: 6, plain: 3, nope: 1 } }, manifests)
  assert.equal(t.modes.orient.callBudget, 6)
  assert.equal(t.modes.plain.callBudget, 3)
  assert.ok(t.problems.some((p) => /"nope" is not a defined mode/.test(p)))
  const off = modeTable({ default: 'plain', budgets: { orient: null } }, manifests)
  assert.equal(off.modes.orient.callBudget, undefined)
  const bad = modeTable({ default: 'plain', budgets: { orient: 999 } }, manifests)
  assert.equal(bad.modes.orient.callBudget, 12, 'the suggestion stays')
  assert.ok(bad.problems.some((p) => /callBudget must be an integer/.test(p)))
})

test('toolOffered: a tier list keeps only those tiers; blocks and the loop own tools are not tools', () => {
  const view = {
    disabledPlugins: new Set(),
    disabledToolsets: new Set(),
    mode: { when: 'w', toolsets: [], off: [], tiers: ['READ'] },
  }
  assert.equal(toolOffered({ owner: 'x', tier: 'READ' }, view), true)
  assert.equal(toolOffered({ owner: 'x', tier: 'ACT' }, view), false)
  assert.equal(toolOffered({ owner: 'x', tier: 'APPROVE' }, view), false)
  assert.equal(toolOffered({ owner: 'agent-loop', tier: 'ACT' }, view), true)
  assert.equal(toolOffered({ owner: 'x' }, view), true, 'no tier given (a context block)')
})

test('modeLine names the limits of the current mode', () => {
  const modes = {
    orient: { when: 'o', toolsets: [], off: [], callBudget: 12 },
    plan: { when: 'p', toolsets: [], off: [], tiers: ['READ'] },
  }
  assert.match(
    modeLine(modes, 'orient', false),
    /^Mode: orient \(tool budget: 12 calls per user message\)\./,
  )
  assert.match(modeLine(modes, 'plan', true), /^Mode: plan \(read-only tools\)\./)
})

test('a read-only mode offers no ACT tool and refuses a forced call with the mode message', async () => {
  const b = await bootModes({
    default: 'plan',
    defs: { plan: { when: 'plan only', toolsets: [], tiers: ['READ'] } },
  })
  try {
    const s = newSession(b)
    const ran = tools(b)
    globalThis.__llm.script.length = 0
    globalThis.__llm.requests.length = 0
    globalThis.__llm.script.push(tc('t1', 'touch')) // a hostile or buggy endpoint calls it anyway
    globalThis.__llm.script.push({ content: 'ok' })
    await send(b, s, 'plan it')
    await finished(b, s)
    assert.ok(!toolNames().includes('touch') && toolNames().includes('peek'))
    assert.deepEqual(ran, [])
    const r = events(b, s, 'tool_result')[0].payload
    assert.equal(r.ok, false)
    assert.match(r.content, /not offered in mode "plan"|was not offered to you/)
  } finally {
    await b.close()
  }
})

test('the tool budget leaves only ask_user once used up; a new user message starts it again', async () => {
  const b = await bootModes({
    default: 'orient',
    defs: { orient: { when: 'overview', toolsets: [], callBudget: 2 } },
  })
  try {
    const s = newSession(b)
    const ran = tools(b)
    globalThis.__llm.script.length = 0
    globalThis.__llm.requests.length = 0
    globalThis.__llm.script.push(tc('b1', 'peek'))
    globalThis.__llm.script.push(tc('b2', 'peek'))
    globalThis.__llm.script.push(tc('b3', 'peek')) // asked although only ask_user is offered
    globalThis.__llm.script.push({ content: 'summary' })
    await send(b, s, 'lay of the land')
    await finished(b, s)
    const reqs = globalThis.__llm.requests
    assert.ok(toolNames().length > 0)
    assert.ok(reqs[1].tools.length > 1, 'the second request still offers the tools')
    assert.deepEqual(
      reqs[2].tools.map((t) => t.function.name),
      ['ask_user'],
      'budget used up: only ask_user',
    )
    assert.match(
      reqs[2].messages.at(-1).content,
      /^\[agent-loop:limit\] Tool budget of mode "orient" \(2 calls\) is used up/,
    )
    assert.deepEqual(ran, ['peek', 'peek'], 'the third call did not run')
    const refused = events(b, s, 'tool_result').find((e) => e.payload.call_id === 'b3').payload
    assert.match(refused.content, /Tool budget of mode "orient" \(2 calls\) is used up/)
    assert.equal(events(b, s, 'agent-loop.limit').length, 1, 'the line is written once')
    const all = events(b, s)
    const lastReq = all.filter((e) => e.kind === 'request').at(-1)
    const rebuilt = rebuildRequest(all, lastReq.seq, { blobs: b.kernel.blobs })
    assert.deepEqual(rebuilt.messages, reqs.at(-1).messages)
    assert.deepEqual(rebuilt.tools, reqs.at(-1).tools)

    // a new user message: a new budget
    globalThis.__llm.script.push({ content: 'again' })
    await send(b, s, 'and now?')
    await finished(b, s)
    assert.ok(globalThis.__llm.requests.at(-1).tools.length > 1)
  } finally {
    await b.close()
  }
})
