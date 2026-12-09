/**
 * Plugin dependencies (kernel/deps.js): versioned services, ranges, engines, duplicate providers,
 * enable/disable plans, and the loader refusing unsatisfiable plugins. Also the server defaults
 * the core plugins now take from their settings.
 *
 * Example:
 *   REPO=$PWD node --test tests/deps.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { depGraph, manifestProblems, needsOf, providesOf } from '../kernel/deps.ts'
import { boot, newSession, events } from './helpers.mjs'

const M = [
  { id: 'llm-a', version: '1.0.0', provides: { llm: '1.4.0' } },
  { id: 'llm-b', version: '1.0.0', provides: { llm: '2.0.0' }, default: false },
  { id: 'agent', version: '1.0.0', provides: ['agent'], requires: { llm: '^1.0.0' } },
  { id: 'ui', version: '1.0.0', requires: ['agent'] },
  { id: 'new', version: '1.0.0', requires: { llm: '>=2' } },
  { id: 'future', version: '1.0.0', engines: { harness: '>=9' } },
]

test('normalizing provides/requires: arrays and maps', () => {
  assert.deepEqual(providesOf(['x']), [{ name: 'x', version: '1.0.0' }])
  assert.deepEqual(providesOf({ x: '2.1.0' }), [{ name: 'x', version: '2.1.0' }])
  assert.deepEqual(needsOf(['x']), [{ name: 'x', range: '*' }])
  assert.deepEqual(needsOf({ x: '^1' }), [{ name: 'x', range: '^1' }])
  assert.deepEqual(manifestProblems({ provides: { x: 'one' }, requires: { y: 'not a range!' } }), [
    'provides "x": "one" is not a version',
    'requires "y": "not a range!" is not a version range',
  ])
})

test('check: missing service, version mismatch, engines, duplicate providers', () => {
  const g = depGraph(M, '0.1.0')
  assert.deepEqual(g.check('agent', new Set(['agent', 'llm-a'])), [])
  assert.match(
    g.check('agent', new Set(['agent']))[0],
    /requires service "llm" \(\^1.0.0\), which no enabled plugin provides/,
  )
  assert.match(
    g.check('agent', new Set(['agent', 'llm-b']))[0],
    /requires service "llm" \^1.0.0, but llm-b provides 2.0.0/,
  )
  assert.match(g.check('future', new Set(['future']))[0], /needs harness >=9 \(this is 0.1.0\)/)
  assert.match(g.check('llm-a', new Set(['llm-a', 'llm-b']))[0], /also provided by llm-b/)
})

test('plan: enabling pulls in a matching provider; disabling cascades to dependents', () => {
  const g = depGraph(M, '0.1.0')
  assert.deepEqual(g.plan('ui', true, new Set()), {
    enable: ['agent', 'llm-a'],
    disable: [],
    problems: [],
  })
  assert.deepEqual(
    g.plan('new', true, new Set()).enable,
    ['llm-b'],
    'picks the provider whose version matches',
  )
  assert.deepEqual(g.plan('llm-a', false, new Set(['llm-a', 'agent', 'ui'])).disable, [
    'agent',
    'ui',
  ])
  assert.deepEqual(g.plan('ui', false, new Set(['llm-a', 'agent', 'ui'])).disable, [])
})

test('loader: a plugin whose required version is not provided fails with the reason', async () => {
  const b = await boot({ plugins: ['fake-llm', 'needs-llm-v9'] })
  try {
    const p = b.kernel.plugins.get('needs-llm-v9')
    assert.equal(p.status, 'failed')
    assert.match(p.error, /requires service "llm" >=9/)
  } finally {
    await b.close()
  }
})

test('code-exec settings: tools offered and output cap', async () => {
  const b = await boot({
    plugins: ['sandbox-fake', 'code-exec'],
    config: { plugins: { config: { 'code-exec': { tools: ['run_code'], modelCap: 600 } } } },
  })
  try {
    const names = b.kernel.tools.list().map((t) => t.name)
    assert.ok(names.includes('run_code'))
    assert.ok(!names.includes('bash'), 'bash not offered')
    b.kernel.tools.policies.push({ id: 't', owner: 't', check: () => ({ allow: 't' }) })
    const s = newSession(b)
    const r = await b.kernel.tools.dispatch(s, {
      id: 'c1',
      name: 'run_code',
      args: { language: 'python', code: '#' + 'x'.repeat(5000) },
    })
    assert.match(r.content, /truncated \d+ chars/)
    assert.ok(r.content.length < 1200)
  } finally {
    await b.close()
  }
})

test('approvals settings: alwaysAllow runs an ACT tool without asking', async () => {
  const b = await boot({
    plugins: ['sandbox-fake', 'code-exec', 'approvals'],
    config: { plugins: { config: { approvals: { alwaysAllow: ['run_code'] } } } },
  })
  try {
    const s = newSession(b)
    const r = await b.kernel.tools.dispatch(s, {
      id: 'c1',
      name: 'run_code',
      args: { language: 'python', code: 'print(1)' },
    })
    assert.equal(events(b, s, 'approval_request').length, 0)
    assert.ok(!r.isError)
    assert.match(r.content, /ran main.py/)
  } finally {
    await b.close()
  }
})
