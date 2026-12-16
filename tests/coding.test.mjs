/**
 * The coding plugin: core rules before the tool catalogue, presence line, one playbook per mode,
 * the context.md override, and nothing changed for chats where it is off.
 *
 * Example:
 *   REPO=$PWD node --test tests/coding.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { boot, newSession, events, until } from './helpers.mjs'
import { parseOverrides } from '../plugins/coding/overrides.ts'
import { presence } from '../plugins/coding/presence.ts'
import { SHIPPED, fill } from '../plugins/coding/text.ts'

const P = ['fake-llm', 'agent-loop', 'approvals', 'coding']

/** Boot with config for agent-loop and coding. */
const bootCoding = (agent = {}, coding = {}, plugins = P) =>
  boot({
    plugins,
    config: {
      plugins: {
        config: {
          'agent-loop': { modes: { default: 'work', router: { enabled: false } }, ...agent },
          coding,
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
/** The system prompt of the last request the fake model got. */
const system = () => globalThis.__llm.requests.at(-1).messages[0].content

test('presence: the newest event that starts a run decides', () => {
  assert.equal(presence([]), 'attended')
  assert.equal(presence([{ kind: 'user', actor: 'user' }]), 'attended')
  assert.equal(
    presence([
      { kind: 'user', actor: 'user' },
      { kind: 'inject', actor: 'watchdog' },
    ]),
    'unattended',
  )
  assert.equal(
    presence([
      { kind: 'inject', actor: 'watchdog' },
      { kind: 'user', actor: 'user' },
    ]),
    'attended',
  )
  assert.equal(presence([{ kind: 'inject', actor: 'user' }]), 'attended')
  assert.equal(
    presence([
      { kind: 'inject', actor: 'watchdog' },
      { kind: 'assistant' },
      { kind: 'tool_result' },
    ]),
    'unattended',
  )
})

test('parseOverrides: known sections, cut length, unknown or repeated ones reported', () => {
  const o = parseOverrides(
    'ignored\n## general\nRules {notes}.\n## attended\nHere.\n## playbook: orient\nLook.\nMore.\n' +
      '## playbook: nope\nx\n## general\ntwice\n## playbook: work\n' +
      'y'.repeat(9000),
  )
  assert.equal(o.general, 'Rules {notes}.')
  assert.equal(o.attended, 'Here.')
  assert.equal(o.playbooks.orient, 'Look.\nMore.')
  assert.equal(o.playbooks.work.length, 8000)
  assert.equal(o.playbooks.nope, undefined)
  assert.ok(o.problems.some((p) => /unknown section "playbook: nope"/.test(p)))
  assert.ok(o.problems.some((p) => /"general" appears twice/.test(p)))
  assert.ok(o.problems.some((p) => /longer than 8000/.test(p)))
  assert.equal(fill('a {notes} {presence}', { notes: 'N', presence: 'P' }), 'a N P')
})

test('the core rules come first, with the presence line; only the playbook of the mode follows', async () => {
  const b = await bootCoding()
  try {
    const s = newSession(b)
    b.kernel.tools.register({ name: 'peek', tier: 'READ', run: () => 'ok' }, 'tester')
    globalThis.__llm.script.length = 0
    globalThis.__llm.requests.length = 0
    globalThis.__llm.script.push({ content: 'hi' })
    await send(b, s, 'hello')
    await finished(b, s)
    const text = system()
    assert.ok(text.includes('## How to work'), text.slice(0, 300))
    assert.match(text, /- The user is present and answers ask_user forms\./)
    assert.match(text, /in \/work\/NOTES\.md \(outside any repo\)/)
    assert.match(text, /## playbook: work\n/)
    assert.ok(!/## playbook: orient/.test(text), 'other playbooks are not shown')
    assert.match(text, /Mode: work\./)
    // the mode line lists the others with their limits only once they are current
    assert.match(text, /orient \(the user wants an overview/)
    // the core block comes before the playbook
    assert.ok(text.indexOf('## How to work') < text.indexOf('## playbook: work'))
  } finally {
    await b.close()
  }
})

test('an unattended run says so; the user speaking again flips it back', async () => {
  const b = await bootCoding()
  try {
    const s = newSession(b)
    b.kernel.tools.register({ name: 'peek', tier: 'READ', run: () => 'ok' }, 'tester')
    const agent = b.kernel.services.get('agent').impl
    globalThis.__llm.script.length = 0
    globalThis.__llm.requests.length = 0
    globalThis.__llm.script.push({ content: 'one' })
    await send(b, s, 'hello')
    await finished(b, s)
    globalThis.__llm.script.push({ content: 'two' })
    agent.inject(s, { source: 'timer', event: 'tick', text: 'scheduled check' })
    await until(() => events(b, s, 'assistant').length >= 2, 5000, 'woken run')
    await finished(b, s)
    assert.match(system(), /This run was started without the user/)
    assert.ok(!/The user is present/.test(system()))
    globalThis.__llm.script.push({ content: 'three' })
    await send(b, s, 'back again')
    await finished(b, s)
    assert.match(system(), /The user is present/)
  } finally {
    await b.close()
  }
})

test('a mode shows its own playbook, and a read-only mode offers no ACT tool', async () => {
  const b = await bootCoding({ modes: { default: 'plan', router: { enabled: false } } })
  try {
    const s = newSession(b)
    b.kernel.tools.register({ name: 'peek', tier: 'READ', run: () => 'ok' }, 'tester')
    b.kernel.tools.register({ name: 'write_it', tier: 'ACT', run: () => 'ok' }, 'tester')
    globalThis.__llm.script.length = 0
    globalThis.__llm.requests.length = 0
    globalThis.__llm.script.push({ content: 'a plan' })
    await send(b, s, 'plan this')
    await finished(b, s)
    assert.match(system(), /## playbook: plan\nPlan only/)
    assert.match(system(), /Mode: plan \(read-only tools\)\./)
    const names = globalThis.__llm.requests.at(-1).tools.map((t) => t.function.name)
    assert.ok(names.includes('peek') && !names.includes('write_it'))
  } finally {
    await b.close()
  }
})

test('the budgets setting changes the mode line and the limit without copying the mode', async () => {
  const b = await bootCoding({
    modes: { default: 'orient', router: { enabled: false }, budgets: { orient: 5 } },
  })
  try {
    const s = newSession(b)
    b.kernel.tools.register({ name: 'peek', tier: 'READ', run: () => 'ok' }, 'tester')
    globalThis.__llm.script.length = 0
    globalThis.__llm.requests.length = 0
    globalThis.__llm.script.push({ content: 'x' })
    await send(b, s, 'lay of the land')
    await finished(b, s)
    assert.match(system(), /Mode: orient \(tool budget: 5 calls per user message\)\./)
  } finally {
    await b.close()
  }
})

test('context.md replaces the shipped texts when overrides is on, and is ignored when off', async () => {
  for (const overrides of [true, false]) {
    const b = await bootCoding({}, { overrides, notesFile: '/work/MY.md' })
    try {
      const dir = path.join(b.home, 'plugins', 'coding')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(
        path.join(dir, 'context.md'),
        '## general\nMY RULES ({presence}) notes in {notes}\n## playbook: work\nMY WORK PLAYBOOK\n',
      )
      const dataDir = b.kernel.plugins?.get?.('coding')?.dataDir
      if (dataDir && dataDir !== dir) {
        fs.mkdirSync(dataDir, { recursive: true })
        fs.copyFileSync(path.join(dir, 'context.md'), path.join(dataDir, 'context.md'))
      }
      const s = newSession(b)
      b.kernel.tools.register({ name: 'peek', tier: 'READ', run: () => 'ok' }, 'tester')
      globalThis.__llm.script.length = 0
      globalThis.__llm.requests.length = 0
      globalThis.__llm.script.push({ content: 'x' })
      await send(b, s, 'hi')
      await finished(b, s)
      if (overrides) {
        assert.match(
          system(),
          /MY RULES \(The user is present and answers ask_user forms\.\) notes in \/work\/MY\.md/,
        )
        assert.match(system(), /## playbook: work\nMY WORK PLAYBOOK/)
      } else {
        assert.ok(!/MY RULES/.test(system()))
        assert.ok(system().includes(fill(SHIPPED.core.split('\n')[0], {})))
      }
    } finally {
      await b.close()
    }
  }
})

test('switched off in a chat, the coding blocks are gone and other plugins are unchanged', async () => {
  const b = await bootCoding({ sessionPlugins: ['peeker'] })
  try {
    const s = newSession(b)
    b.kernel.tools.register({ name: 'peek', tier: 'READ', run: () => 'ok' }, 'peeker')
    globalThis.__llm.script.length = 0
    globalThis.__llm.requests.length = 0
    globalThis.__llm.script.push({ content: 'x' })
    await send(b, s, 'hi')
    await finished(b, s)
    assert.ok(!/## How to work|## playbook/.test(system()))
    const names = globalThis.__llm.requests.at(-1).tools.map((t) => t.function.name)
    assert.deepEqual(
      names.filter((n) => !['read_result', 'switch_mode'].includes(n)),
      ['peek'],
    )
  } finally {
    await b.close()
  }
})
