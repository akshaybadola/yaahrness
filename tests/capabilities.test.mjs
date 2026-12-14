/**
 * Plugin capabilities, runtime selection and plugin hosts.
 *
 * Example:
 *   node --test tests/capabilities.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { boot, newSession, until, tmp } from './helpers.mjs'

/** Dispatch a tool and return its result payload. */
const run = (b, s, name, args = {}) =>
  b.kernel.tools.dispatch(s, { id: `c${Math.random().toString(36).slice(2, 8)}`, name, args })

test('declared capabilities: allowed calls pass, undeclared ones throw and are reported', async () => {
  process.env.CAPS_DEMO_KEY = 'demo-secret'
  process.env.OTHER_KEY = 'nope'
  const b = await boot({ plugins: ['caps-demo'] })
  try {
    const s = newSession(b)
    assert.equal((await run(b, s, 'caps_try', { what: 'append-own' })).content, 'ok')
    assert.equal((await run(b, s, 'caps_try', { what: 'secret' })).content, 'ok demo-secret')
    const other = await run(b, s, 'caps_try', { what: 'append-other' })
    assert.equal(other.ok, false)
    assert.match(
      other.content,
      /capability "events.append" \(undeclaredkind\) not declared by caps-demo/,
    )
    assert.match((await run(b, s, 'caps_try', { what: 'secret-other' })).content, /"secrets"/)
    assert.match((await run(b, s, 'caps_try', { what: 'route' })).content, /"http.routes"/)

    const r = await (await b.fetch(`${b.base}/plugins/caps-demo/capabilities`)).json()
    assert.equal(r.mode, 'inproc')
    assert.equal(r.policy, 'enforce')
    assert.deepEqual(r.declared['events.append'], ['caps-demo.*'])
    assert.equal(r.used['events.append']['caps-demo.note'], 1)
    assert.ok(r.denied.some((d) => d.cap === 'events.append' && d.value === 'undeclaredkind'))
    assert.ok(r.denied.some((d) => d.cap === 'secrets' && d.value === 'OTHER_KEY'))
  } finally {
    await b.close()
  }
})

/** A plugin folder (in a fresh plugins dir) whose manifest declares no capabilities. */
function undeclaredPlugin() {
  const dir = tmp('undecl-')
  fs.mkdirSync(path.join(dir, 'bare'))
  fs.writeFileSync(
    path.join(dir, 'bare/plugin.json'),
    JSON.stringify({ id: 'bare', version: '1.0.0', default: false }),
  )
  fs.writeFileSync(
    path.join(dir, 'bare/index.js'),
    `export default (k) => k.events.on('user', () => {})\n`,
  )
  return dir
}

test('mode "warn" allows undeclared use but records it; undeclared plugins follow "undeclared"', async () => {
  const b = await boot({ plugins: ['caps-demo'], config: { capabilities: { mode: 'warn' } } })
  try {
    const s = newSession(b)
    assert.equal((await run(b, s, 'caps_try', { what: 'append-other' })).content, 'ok')
    const r = await (await b.fetch(`${b.base}/plugins/caps-demo/capabilities`)).json()
    assert.ok(r.denied.some((d) => d.outcome === 'warned'))
  } finally {
    await b.close()
  }
  // default "deny": a plugin without a capabilities block fails its load, before any setup
  const dir = undeclaredPlugin()
  const trusted = { trusted: [dir] }
  const d = await boot({ plugins: ['bare'], pluginDirs: [dir], config: { plugins: trusted } })
  try {
    assert.equal(d.kernel.caps.undeclared, 'deny')
    assert.equal(d.kernel.plugins.get('bare').status, 'failed')
    assert.match(d.kernel.plugins.get('bare').error, /declares no capabilities/)
  } finally {
    await d.close()
  }
  // "warn": loads, every use allowed and reported
  const w = await boot({
    plugins: ['bare'],
    pluginDirs: [dir],
    config: { plugins: trusted, capabilities: { undeclared: 'warn' } },
  })
  try {
    assert.equal(w.kernel.plugins.get('bare').status, 'loaded')
    const r = await (await w.fetch(`${w.base}/plugins/bare/capabilities`)).json()
    assert.equal(r.policy, 'undeclared:warn')
    assert.ok(r.denied.some((x) => x.cap === 'events.subscribe' && x.outcome === 'undeclared'))
  } finally {
    await w.close()
  }
  // a typo never loosens the checks
  await assert.rejects(
    boot({ plugins: [], config: { capabilities: { undeclared: 'dney' } } }),
    /capabilities.undeclared: "dney"/,
  )
})

test('runtime: plugins outside trusted folders run in their own host; config picks the mode', async () => {
  const b = await boot({ plugins: ['host-demo'], config: { plugins: { trusted: [] } } })
  try {
    assert.equal(b.kernel.plugins.get('host-demo').mode, 'host:host-demo')
    assert.equal(b.kernel.plugins.get('host-demo').status, 'loaded')
  } finally {
    await b.close()
  }
  const c = await boot({
    plugins: ['host-demo'],
    config: { plugins: { runtime: { 'host-demo': 'bogus' } } },
  })
  try {
    assert.match(c.kernel.plugins.get('host-demo').error, /not "inproc" or "host:<group>"/)
  } finally {
    await c.close()
  }
})

for (const mode of ['inproc', 'host:demo']) {
  test(`host-demo behaves the same ${mode}: tools, services, callbacks, policy, context, routes, events`, async () => {
    process.env.HOST_DEMO_KEY = 's3'
    process.env.OTHER_SECRET = 'leak'
    const b = await boot({
      plugins: ['host-demo', 'net-py'],
      config: {
        plugins: { runtime: { 'host-demo': mode } },
        capabilities: { netAllowPrivate: true },
      },
    })
    try {
      assert.equal(
        b.kernel.plugins.get('host-demo').status,
        'loaded',
        b.kernel.plugins.get('host-demo').error,
      )
      const s = newSession(b)
      const info = JSON.parse((await run(b, s, 'hd_info')).content)
      assert.equal(info.secret, 's3')
      if (mode === 'inproc') {
        assert.equal(info.pid, process.pid)
      } else {
        assert.notEqual(info.pid, process.pid)
        assert.equal(info.remote, true)
        assert.equal(info.other, null, 'undeclared secrets do not reach the host')
        assert.equal(info.fsDenied, true, 'Node permission model blocks reads outside its folders')
      }
      // service provided by the plugin, called from the kernel side
      const svc = b.kernel.services.get('host-demo').impl
      assert.equal(await svc.add(2, 3), 5)
      // callbacks in both directions: a Python process hands a callable to the service
      const tick = JSON.parse((await run(b, s, 'net_tick')).content)
      assert.equal(tick.result, 'py got tick')
      assert.deepEqual(tick.ticks, ['tick'])
      // policy
      const denied = await run(b, s, 'hd_forbidden')
      assert.equal(denied.denied, true)
      assert.match(denied.content, /host-demo says no/)
      // context
      const ctx = await b.kernel.collectContext(s)
      assert.ok(ctx.some((c) => c.text === `host-demo context for ${s}`))
      // route
      const r = await b.fetch(`${b.base}/host-demo/echo?q=1`, {
        method: 'POST',
        headers: { 'x-harness-token': b.kernel.token, 'content-type': 'application/json' },
        body: JSON.stringify({ a: 1 }),
      })
      assert.equal(r.status, 201)
      assert.deepEqual(await r.json(), { got: { a: 1 }, q: '1' })
      // subscription -> append from the handler
      b.kernel.store.open(s).append('host-demo.ping', { n: 7 }, { actor: 'test' })
      await until(() => b.kernel.store.open(s).latest('host-demo.pong'), 5000, 'pong')
      // cancellation reaches the tool
      const ac = new AbortController()
      const p = b.kernel.tools.dispatch(
        s,
        { id: 'slow1', name: 'hd_slow', args: {} },
        { signal: ac.signal },
      )
      setTimeout(() => ac.abort(), 200)
      assert.equal((await p).aborted, true)
    } finally {
      await b.close()
    }
  })
}

test('process plugin: declared secrets only, egress proxy admits declared hosts only', async () => {
  process.env.NET_PY_KEY = 'k1'
  process.env.OTHER_SECRET = 'leak'
  const server = http.createServer((req, res) => res.end('hello'))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const b = await boot({ plugins: ['net-py'], config: { capabilities: { netAllowPrivate: true } } })
  try {
    const s = newSession(b)
    assert.deepEqual(JSON.parse((await run(b, s, 'net_env')).content), {
      NET_PY_KEY: 'k1',
      OTHER: null,
      proxy: true,
    })
    assert.equal(
      (await run(b, s, 'net_get', { url: `http://127.0.0.1:${port}/` })).content,
      '200 hello',
    )
    const no = await run(b, s, 'net_get', { url: `http://localhost:${port}/` })
    assert.match(no.content, /403/)
    const r = await (await b.fetch(`${b.base}/plugins/net-py/capabilities`)).json()
    assert.equal(r.used.net['127.0.0.1'], 1)
    assert.ok(r.denied.some((d) => d.cap === 'net' && d.value === 'localhost'))
  } finally {
    await b.close()
    server.close()
  }
})

test('egress proxy: loopback needs host:port declared literally; the harness port never', async () => {
  const server = http.createServer((req, res) => res.end('hello'))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  // the fixture declares a bare "127.0.0.1": no longer enough for a private address
  const bare = await boot({ plugins: ['net-py'] })
  try {
    const s = newSession(bare)
    const no = await run(bare, s, 'net_get', { url: `http://127.0.0.1:${port}/` })
    assert.match(no.content, /403/, 'a bare literal does not reach loopback')
  } finally {
    await bare.close()
  }
  // the operator grants host:port -> admitted; any other port of that host is refused
  const b = await boot({
    plugins: ['net-py'],
    config: { plugins: { grants: { 'net-py': { net: [`127.0.0.1:${port}`] } } } },
  })
  try {
    const s = newSession(b)
    const ok = await run(b, s, 'net_get', { url: `http://127.0.0.1:${port}/` })
    assert.equal(ok.content, '200 hello', 'declared literally with its port')
    // the kernel API itself: refused even when declared (finding B)
    const apiPort = Number(new URL(b.base).port)
    await b.fetch(`${b.base}/hello`) // the kernel learns the port it is reached on
    b.kernel.plugins.get('net-py').manifest.capabilities.net.push(`127.0.0.1:${apiPort}`)
    b.kernel.plugins.get('net-py').manifest.grants.net.push(`127.0.0.1:${apiPort}`)
    const api = await run(b, s, 'net_get', { url: `http://127.0.0.1:${apiPort}/hello` })
    assert.match(api.content, /403/, 'the harness API is never reachable through the proxy')
  } finally {
    await b.close()
    server.close()
  }
})
