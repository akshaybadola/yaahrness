/**
 * Managed mode (docs/MANAGED_MODE.md, kernel/managed.ts): the routes it turns off, GET /config
 * read-only, the options it refuses to start with, and GET /managed/busy with its sources (tool
 * calls in flight, services' busy(): agent turns, scheduler jobs, sandbox terminals).
 *
 * Example:
 *   REPO=$PWD node --test tests/managed.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { boot, newSession, until, tmp, REPO, FIXTURES } from './helpers.mjs'
import { discover } from '../kernel/plugins.ts'
import { busyReport, managedProblems, managedRefusal } from '../kernel/managed.ts'

/** Only the harness's own plugins run in-process (what a generated config says). */
const OWN = { trusted: [path.join(REPO, 'plugins')] }

/** Boot a managed kernel with a config file (so write routes would otherwise work). */
async function managed(plugins = ['notify'], extra = {}) {
  const b = await boot({ plugins, config: { managed: true, plugins: { ...OWN, ...extra } } })
  b.kernel.configPath = path.join(b.home, 'harness.config.yaml')
  fs.writeFileSync(b.kernel.configPath, 'managed: true\n')
  return b
}

const OFF = [
  ['PUT', '/config/kernel', { values: { 'log.level': 'debug' } }],
  ['PUT', '/config/plugins/notify', { values: {} }],
  ['PUT', '/config/enabled', { enabled: ['notify'] }],
  ['PUT', '/config/env', { values: {} }],
  ['PUT', '/config/locations', {}],
  ['POST', '/config/mounts/notify', {}],
  ['POST', '/config/restart', {}],
  ['POST', '/config/sandbox/restart', {}],
  ['GET', '/logs'],
  ['POST', '/logs/level', { level: 'debug' }],
  ['DELETE', '/plugins/notify/session-grants/s1'],
]

test('managed mode: config writes, logs, folder approvals and grant revocation are off', async () => {
  const b = await managed()
  try {
    for (const [method, p, body] of OFF) {
      const r = await b.api(method, p, body)
      assert.equal(r.status, 403, `${method} ${p}: ${r.text}`)
      assert.match(r.json?.error?.message || '', /managed mode/, `${method} ${p}`)
    }
    const view = (await b.api('GET', '/config')).json
    assert.equal(view.managed, true)
    assert.equal(view.writable, false)
    assert.equal(view.restartable, false)
    assert.equal(view.sandboxRestartable, false)
    assert.equal((await b.api('GET', '/config/plan')).status !== 403, true, 'reads stay on')
    assert.equal((await b.api('GET', '/sessions')).status, 200)
    // the token is still required before anything else
    assert.equal((await b.api('GET', '/managed/busy', null, { token: '' })).status, 403)
    assert.deepEqual((await b.api('GET', '/managed/busy')).json, { busy: false, why: [] })
  } finally {
    await b.close()
  }
})

test('not managed: the same routes answer as before; no /managed/busy', async () => {
  const b = await boot({ plugins: ['notify'] })
  try {
    assert.equal((await b.api('GET', '/logs')).status, 200)
    assert.equal((await b.api('GET', '/managed/busy')).status, 404)
    assert.equal((await b.api('GET', '/config')).json.managed, false)
  } finally {
    await b.close()
  }
})

test('managed mode refuses options that raise plugin privileges', async () => {
  const bad = [
    [{ grants: { notify: { net: ['x.com'] } } }, /plugins\.grants/],
    [{ trusted: [path.join(REPO, 'plugins'), FIXTURES] }, /plugins\.trusted/],
    [{ runtime: { 'host-demo': 'inproc' } }, /plugins\.runtime\.host-demo/],
    [{ hostPermissions: false }, /hostPermissions/],
    [{ confine: { mode: 'none' } }, /confine\.mode/],
  ]
  for (const [extra, re] of bad) {
    await assert.rejects(managed(['notify'], extra), re, JSON.stringify(extra))
  }
  for (const [caps, re] of [
    [{ mode: 'warn' }, /capabilities\.mode/],
    [{ undeclared: 'allow' }, /capabilities\.undeclared/],
    [{ netAllowPrivate: true }, /netAllowPrivate/],
  ]) {
    assert.match(
      managedProblems({ root: REPO, config: { managed: true, capabilities: caps } }).join(),
      re,
    )
  }
  // sandbox files of workspace "bind" live in the user's own data folder only
  const home = '/gw/users/alice/data'
  const bind = (sandboxPodman) => ({
    root: REPO,
    home,
    config: { plugins: { ...OWN, config: { 'sandbox-podman': sandboxPodman } } },
  })
  for (const baseDir of [undefined, '/srv/shared', '../other', '/gw/users/alice/data2/x', '/']) {
    assert.match(
      managedProblems(bind({ workspace: 'bind', baseDir })).join(),
      /workspace "bind" needs baseDir inside the user's data folder/,
      String(baseDir),
    )
  }
  for (const ok of [
    { workspace: 'bind', baseDir: `${home}/sandbox` },
    { workspace: 'volume' },
    {},
  ]) {
    assert.deepEqual(managedProblems(bind(ok)), [], JSON.stringify(ok))
  }
  assert.deepEqual(managedProblems(bind({ workspace: 'bind', baseDir: 'sandbox' })), [])
  // the harness's own plugins may be pinned in-process; nothing else is refused
  assert.deepEqual(
    managedProblems({ root: REPO, config: { plugins: { ...OWN, runtime: { notify: 'inproc' } } } }),
    [],
  )
})

test('managed mode: a plugin from another folder runs out of process, never in the kernel', async () => {
  const b = await managed(['notify', 'host-demo'])
  try {
    await until(() => b.kernel.plugins.get('host-demo')?.status === 'loaded', 10000, 'host-demo')
    assert.equal(b.kernel.plugins.get('host-demo').manifest.mode, 'host:host-demo')
    assert.equal(b.kernel.plugins.get('notify').manifest.mode, 'inproc')
  } finally {
    await b.close()
  }
})

test('managedRefusal: only the listed core routes', () => {
  assert.match(managedRefusal('POST', '/config/mounts/:id'), /managed/)
  assert.equal(managedRefusal('GET', '/config'), null)
  assert.equal(managedRefusal('GET', '/config/plan'), null)
  assert.equal(managedRefusal('POST', '/sessions/:id/events'), null)
  assert.equal(managedRefusal('GET', '/plugins/:id/capabilities'), null)
})

test('busyReport: tool calls in flight and services that are busy, slow or failing', async () => {
  const running = new Map([['s1:c1', { session: 's1', name: 'bash', since: 1 }]])
  /** A fake kernel with the given services. */
  const kernel = (services) => ({
    tools: { running: new Map() },
    store: { open: (s) => ({ title: `T ${s}` }) },
    services: new Map(Object.entries(services).map(([n, impl]) => [n, { plugin: n, impl }])),
  })
  assert.deepEqual(await busyReport(kernel({ quiet: { busy: () => [] }, plain: {} })), {
    busy: false,
    why: [],
  })
  const k = kernel({ agent: { busy: async () => ['turn running in "Fit"'] } })
  k.tools.running = running
  assert.deepEqual((await busyReport(k)).why, [
    'tool bash in "T s1"',
    'agent: turn running in "Fit"',
  ])
  const t0 = Date.now()
  const r = await busyReport(
    kernel({
      hung: { busy: () => new Promise(() => {}) },
      broken: {
        busy: () => {
          throw new Error('boom')
        },
      },
    }),
  )
  assert.equal(r.busy, true)
  assert.deepEqual(r.why, ['hung: no answer', 'broken: boom'])
  assert.ok(Date.now() - t0 < 5000)
})

test('busy sources: a tool in flight (kernel) and an agent turn (agent-loop busy())', async () => {
  const b = await boot({ plugins: ['fake-llm', 'agent-loop', 'approvals'] })
  try {
    const s = newSession(b, 'Probe run')
    let finish
    b.kernel.tools.register(
      { name: 'slow', description: 'd', tier: 'READ', run: () => new Promise((r) => (finish = r)) },
      'test',
    )
    const call = b.kernel.tools.dispatch(s, { id: 'c1', name: 'slow', args: {} })
    await until(() => finish, 2000, 'tool started')
    assert.deepEqual(
      [...b.kernel.tools.running.values()].map((r) => r.name),
      ['slow'],
    )
    finish('done')
    await call
    assert.equal(b.kernel.tools.running.size, 0)

    const agent = b.kernel.services.get('agent').impl
    globalThis.__llm.script.push({ wait: 10000 })
    await b.api('POST', `/agent-loop/sessions/${s}/message`, { text: 'go', settings: {} })
    await until(() => agent.running(s), 2000, 'turn started')
    assert.deepEqual(agent.busy(), ['turn running in "Probe run"'])
    await b.api('POST', `/agent-loop/sessions/${s}/stop`)
    await until(() => !agent.running(s), 5000, 'turn stopped')
    assert.deepEqual(agent.busy(), [])
  } finally {
    await b.close()
  }
})

test('managed mode loads only plugins with tenancy "user"; tenancy must be user or operator', async () => {
  const b = await managed(['notify', 'sandbox-git', 'caps-demo'])
  try {
    assert.equal(b.kernel.plugins.get('notify').status, 'loaded')
    for (const id of ['sandbox-git', 'caps-demo']) {
      const p = b.kernel.plugins.get(id)
      assert.equal(p.status, 'failed', id)
      assert.match(p.error, /operator plugin/, id)
    }
    assert.match(b.kernel.plugins.get('sandbox-git').error, /tenancy "operator"/)
    assert.match(b.kernel.plugins.get('caps-demo').error, /tenancy "unset"/)
  } finally {
    await b.close()
  }
  // the operator's own kernel loads them as before
  const own = await boot({ plugins: ['caps-demo'] })
  try {
    assert.equal(own.kernel.plugins.get('caps-demo').status, 'loaded')
  } finally {
    await own.close()
  }
  const dir = path.join(tmp('ten-'), 'odd')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'plugin.json'),
    JSON.stringify({ id: 'odd', version: '1.0.0', tenancy: 'anyone' }),
  )
  const found = discover([path.dirname(dir)])
  assert.match(
    found.get('!odd')?.error || [...found.values()].find((m) => m.id === 'odd')?.error || '',
    /tenancy/,
  )
})
