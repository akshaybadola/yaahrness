/**
 * Composer slash commands: parsing, the registry (built-ins win, `/plugin:name`), dispatch,
 * completion, and a few built-ins against a fake `ui` (commands.js, builtins.js). No kernel.
 *
 * Example:
 *   REPO=$PWD node --test tests/ui-commands.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  applyArg,
  buildRegistry,
  complete,
  listCommands,
  parse,
  resolve,
  run,
  shellSplit,
  unescape,
} from '../plugins/ui-web/web/src/commands.ts'
import { BUILTINS } from '../plugins/ui-web/web/src/builtins.ts'
import { emptyExtensions } from '../plugins/ui-web/web/src/extensions.ts'
import { fold } from '../plugins/ui-web/web/src/events.ts'
import {
  EFFORT_OPTIONS,
  flatten,
  mergeSettings,
  overlay,
} from '../plugins/ui-web/web/src/settings.ts'

/** A fake app-side `ui` that records what commands do. */
function fakeUi(over = {}) {
  const log = []
  const ui = {
    log,
    notice: (t) => log.push(['notice', t]),
    show: (t) => log.push(['show', t]),
    session: () => 's1',
    running: () => false,
    settings: () => ({ model: 'gpt-a', effort: '', tools: 'off' }),
    models: () => ['gpt-a', 'gpt-b', 'other'],
    effortOptions: [
      ['', 'default'],
      ['low', 'low'],
      ['high', 'high'],
    ],
    setModel: (m) => log.push(['model', m]),
    setEffort: (e) => log.push(['effort', e]),
    setTools: (t) => log.push(['tools', t]),
    fork: (t) => log.push(['fork', t]),
    retry: () => log.push(['retry']),
    stop: () => log.push(['stop']),
    pluginOff: () => false,
    ...over,
  }
  return ui
}

/** A plugin `ui.command` contribution as extensions.js loads it. */
const contrib = (plugin, data, mod) => ({ plugin, data, mod })

test('shellSplit and parse', () => {
  assert.deepEqual(shellSplit(`a "b c" 'd e' f\\ g`), ['a', 'b c', 'd e', 'f g'])
  assert.deepEqual(shellSplit('  '), [])
  assert.deepEqual(shellSplit('""'), [''])
  assert.deepEqual(parse('/model  gpt-5 '), { name: 'model', argv: ['gpt-5'], rest: 'gpt-5' })
  assert.deepEqual(parse('/now fix it\nthen test').rest, 'fix it\nthen test')
  assert.equal(parse('/git:status x').name, 'git:status')
  assert.equal(parse('hello /model'), null)
  assert.equal(parse('//model'), null, '// escapes')
  assert.equal(parse('/etc/passwd is odd'), null, 'a path is not a command')
  assert.equal(parse('/'), null)
  assert.equal(unescape('//model x'), '/model x')
  assert.equal(unescape('/model'), '/model')
})

test('registry: built-ins win, plugin commands keep /plugin:name, bad ones are skipped', () => {
  const ran = []
  const t = buildRegistry(BUILTINS, [
    contrib('p1', { name: 'model', help: 'mine' }, { run: () => ran.push('p1') }),
    contrib('p2', { name: 'files', aliases: ['ls', 'Bad Alias'] }, { run: () => ran.push('p2') }),
    contrib('p3', { name: 'files' }, { run: () => ran.push('p3') }),
    contrib('p4', { name: 'Bad Name' }, { run() {} }),
    contrib('p5', { name: 'norun' }, {}),
  ])
  assert.equal(t.model.plugin, null)
  assert.equal(t['p1:model'].plugin, 'p1')
  assert.equal(t['p1:model'].primary, 'p1:model')
  assert.equal(t.files.plugin, 'p2', 'first plugin keeps the short name')
  assert.equal(t.ls.plugin, 'p2')
  assert.equal(t['p3:files'].plugin, 'p3')
  assert.ok(!('norun' in t) && !Object.keys(t).some((k) => k.startsWith('p4')))
  assert.ok(!Object.keys(t).some((k) => k.includes(' ')))
  const listed = listCommands(t)
  assert.equal(listed.filter((c) => c.name === 'files').length, 2)
  assert.ok(listed.findIndex((c) => c.plugin) > listed.findLastIndex((c) => !c.plugin))
})

test('dispatch: unknown, errors and switched-off plugins go to notice', async () => {
  const t = buildRegistry(BUILTINS, [
    contrib(
      'p',
      { name: 'boom' },
      {
        run: () => {
          throw new Error('kaput')
        },
      },
    ),
    contrib('q', { name: 'hi' }, { run: ({ argv, rest, ui }) => ui.notice(`${argv}|${rest}`) }),
  ])
  assert.equal(resolve('just text', t), null)
  assert.equal(resolve('/nope', t).cmd, null)
  const ui = fakeUi()
  await run(resolve('/boom', t), { api: {}, ui })
  await run(resolve('/hi "a b" c', t), { api: {}, ui })
  await run(resolve('/hi', t), { api: {}, ui: { ...ui, pluginOff: (id) => id === 'q' } })
  assert.deepEqual(ui.log, [
    ['notice', '/boom: kaput'],
    ['notice', 'a b,c|"a b" c'],
    ['notice', '/hi: q is switched off in this chat'],
  ])
})

test('completion: names, then arguments from the command', async () => {
  const t = buildRegistry(BUILTINS, [
    contrib('p', { name: 'mode', args: '<x>' }, { run() {}, complete: () => ['one', 'two'] }),
  ])
  const ui = fakeUi({ commands: () => t })
  const names = await complete('/mo', t, { api: {}, ui })
  assert.deepEqual(
    names.map((s) => s.value),
    ['/mode ', '/model '],
  )
  assert.equal(names[1].keepOpen, true)
  const p = await complete('/p', t, { api: {}, ui })
  assert.ok(!p.some((x) => x.value === '/p:mode '), 'no plugin: twin of a short name')
  assert.ok(
    (await complete('/p:', t, { api: {}, ui })).some((x) => x.value === '/p:mode '),
    'unless a colon is typed',
  )
  assert.deepEqual(await complete('hello', t, { api: {}, ui }), [])
  assert.deepEqual(await complete('//mo', t, { api: {}, ui }), [])
  const models = await complete('/model gpt', t, { api: {}, ui })
  assert.deepEqual(
    models.map((s) => s.value),
    ['gpt-a', 'gpt-b'],
  )
  assert.equal((await complete('/model ', t, { api: {}, ui })).length, 3, 'empty arg: all')
  assert.deepEqual(
    (await complete('/mode ', t, { api: {}, ui })).map((s) => s.value),
    ['one', 'two'],
    'plugin strings become {value}',
  )
  assert.deepEqual(
    (await complete('/tools a', t, { api: {}, ui })).map((s) => s.value),
    ['ask', 'auto'],
  )
  assert.equal(applyArg('/model gp', 'gpt-a'), '/model gpt-a')
  assert.equal(applyArg('/plugins ', 'off', true), '/plugins off ')
  assert.equal(applyArg('/title ', 'two words'), '/title "two words"')
})

test('built-ins: model, effort, tools, fork, retry refuse or act', async () => {
  const t = buildRegistry(BUILTINS)
  const ui = fakeUi({ commands: () => t })
  const go = (text, u = ui) => run(resolve(text, t), { api: {}, ui: u })
  await go('/model gpt-b')
  await go('/model oth') // unique substring
  await go('/model gpt') // ambiguous
  await go('/effort default')
  await go('/effort ultra')
  await go('/tools auto')
  await go('/fork My copy')
  await go('/retry', { ...ui, running: () => true })
  await go('/fork', { ...ui, session: () => null })
  assert.deepEqual(
    ui.log.filter(([k]) => k !== 'notice'),
    [
      ['model', 'gpt-b'],
      ['model', 'other'],
      ['effort', ''],
      ['tools', 'auto'],
      ['fork', 'My copy'],
    ],
  )
  const notes = ui.log.filter(([k]) => k === 'notice').map(([, v]) => v)
  assert.ok(notes.some((n) => /ambiguous: gpt-a, gpt-b/.test(n)))
  assert.ok(notes.some((n) => /\/effort: one of default, low, high/.test(n)))
  assert.ok(notes.some((n) => /\/retry: the agent is running/.test(n)))
  assert.ok(notes.some((n) => /\/fork: no chat is open/.test(n)))
})

test('built-ins: /now sends with interrupt through api.sendMessage; /help lists everything', async () => {
  const t = buildRegistry(BUILTINS, [contrib('p', { name: 'zap', help: 'z' }, { run() {} })])
  const ui = fakeUi({ commands: () => t })
  const sent = []
  const api = { sendMessage: (text, opts) => sent.push([text, opts]) }
  await run(resolve('/now stop that, do this', t), { api, ui })
  assert.deepEqual(sent, [['stop that, do this', { interrupt: true }]])
  await run(resolve('/help', t), { api, ui })
  const help = ui.log.find(([k]) => k === 'show')[1]
  for (const b of BUILTINS) {
    assert.ok(help.includes(`/${b.name}`), b.name)
  }
  assert.match(help, /\| `\/zap` \| z \| p \|/)
  await run(resolve('/help /model', t), { api, ui })
  assert.match(ui.log.at(-1)[1], /\*\*`\/model \[name\]`\*\*/)
})

test('help: every built-in has examples; --help, -h, ? and a bare command that needs args show it', async () => {
  for (const b of BUILTINS) {
    assert.match(b.usage || '', /```\n\//, `${b.name} has usage with examples`)
  }
  const t = buildRegistry(BUILTINS, [
    contrib(
      'p',
      { name: 'zap', help: 'z', usage: '```\n/zap fast\n```', requiresArgs: true },
      {
        run: () => {
          throw new Error('should not run')
        },
      },
    ),
  ])
  const ui = fakeUi({ commands: () => t })
  for (const text of ['/zap --help', '/zap -h', '/zap ?', '/zap', '/help zap']) {
    await run(resolve(text, t), { api: {}, ui })
    const [kind, md] = ui.log.at(-1)
    assert.equal(kind, 'show', text)
    assert.match(md, /\*\*`\/zap`\*\*: z/, text)
    assert.match(md, /\/zap fast/, text)
    assert.match(md, /From the p plugin/, text)
  }
  await run(resolve('/title', t), { api: {}, ui })
  assert.match(ui.log.at(-1)[1], /\/title Trainer r1 debugging/, 'bare /title shows examples')
  assert.ok(!ui.log.some(([k]) => k === 'notice'), 'no errors')
})

test('names from plugins and the model never resolve to inherited properties', async () => {
  const t = buildRegistry(BUILTINS)
  for (const name of ['constructor', 'tostring', 'hasownproperty', '__proto__']) {
    assert.equal(resolve(`/${name}`, t)?.cmd ?? null, null, name)
  }
  const ext = emptyExtensions()
  assert.equal(ext.toolcards.constructor, undefined, 'tool card list of a tool named constructor')
  assert.equal(ext.renderers.toString, undefined)
  // a model calling a tool named `constructor`: an ordinary tool card, no crash
  const msgs = fold(
    [{ seq: 1, kind: 'tool_call', payload: { call_id: 'c1', name: 'constructor', args: {} } }],
    {},
    ext,
  )
  assert.equal(msgs[0].role, 'tool')
  assert.equal(msgs[0].name, 'constructor')
})

test('settings keep every effort the picker offers; unknown values fall back', () => {
  for (const [v] of EFFORT_OPTIONS) {
    assert.equal(mergeSettings({ effort: v }).effort, v, v || 'default')
  }
  assert.equal(mergeSettings({ effort: 'extreme' }).effort, '')
  const defaults = mergeSettings({ provider: 'openai', models: { openai: 'm1' } })
  const s = overlay(defaults, { effort: 'max', model: 'm2', tools: 'auto' })
  assert.equal(s.effort, 'max')
  assert.deepEqual(flatten(s), {
    provider: 'openai',
    model: 'm2',
    effort: 'max',
    temperature: '',
    tools: 'auto',
    systemPrompt: '',
  })
  assert.equal(mergeSettings({ provider: 'constructor', tools: 'yes' }).provider, 'azure')
  assert.equal(mergeSettings({ tools: 'yes' }).tools, 'off')
})
