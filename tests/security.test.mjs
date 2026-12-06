/**
 * Security review findings A–E (docs/SECURITY.md): sign-in instead of a token from /hello, the env
 * allowlist, hand-edit-only settings, kernel-only approval events, kernel-stamped actors and asset
 * containment. The egress-proxy part of B is in capabilities.test.mjs.
 *
 * Example:
 *   node --test tests/security.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { boot, newSession, events } from './helpers.mjs'
import { createAuth, loadToken, signLoginCode, TOKEN_FILE } from '../kernel/auth.js'
import { createHost } from '../kernel/host.js'
import { containedDir } from '../kernel/util.js'
import { envKeyRefusal } from '../kernel/settings.js'

/** Dispatch a tool and return its result payload. */
const run = (b, s, name, args = {}, opts = {}) =>
  b.kernel.tools.dispatch(s, { id: `c${Math.random().toString(36).slice(2, 8)}`, name, args }, opts)

/** A fresh temporary folder. */
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'h-sec-'))

// ------------------------------------------------------------------------------------------ A

test('A: /hello never hands out the token; every other route needs it', async () => {
  const b = await boot()
  try {
    const anon = await (await fetch(`${b.base}/hello`)).json()
    assert.equal(anon.authenticated, false)
    assert.equal(anon.token, undefined)
    assert.equal(anon.plugins, undefined, 'nothing about plugins before sign-in')
    assert.equal((await fetch(`${b.base}/sessions`)).status, 403, 'GETs need the token too')
    assert.equal((await fetch(`${b.base}/config`)).status, 403)
    assert.equal((await b.fetch(`${b.base}/sessions`)).status, 200)
    const signed = (await b.api('GET', '/hello')).json
    assert.equal(signed.authenticated, true)
    assert.equal(signed.token, undefined)
  } finally {
    await b.close()
  }
})

test('A: one-time login link -> cookie; the cookie needs x-harness-request for writes', async () => {
  const b = await boot()
  try {
    const code = b.kernel.auth.newCode()
    const r = await fetch(`${b.base}/login?code=${code}`, { redirect: 'manual' })
    assert.equal(r.status, 303)
    assert.equal(r.headers.get('location'), '/')
    const set = r.headers.get('set-cookie')
    assert.match(set, /HttpOnly/)
    assert.match(set, /SameSite=Strict/)
    assert.match(set, /Path=\/api/)
    const cookie = set.split(';')[0]
    // used once only
    assert.equal((await fetch(`${b.base}/login?code=${code}`, { redirect: 'manual' })).status, 403)
    // forged, expired, or for another token
    const [exp, nonce] = code.split('.')
    assert.equal((await fetch(`${b.base}/login?code=${exp}.${nonce}.AAAA`)).status, 403)
    const old = signLoginCode(b.kernel.token, { ttlMs: -1000 })
    assert.equal((await fetch(`${b.base}/login?code=${old}`)).status, 403)
    const other = signLoginCode('f'.repeat(48))
    assert.equal((await fetch(`${b.base}/login?code=${other}`)).status, 403)

    // the cookie authenticates reads (img, EventSource) ...
    const hello = await (await fetch(`${b.base}/hello`, { headers: { cookie } })).json()
    assert.equal(hello.authenticated, true)
    assert.equal((await fetch(`${b.base}/sessions`, { headers: { cookie } })).status, 200)
    // ... but a write also needs the header a form or a link cannot send
    const post = (headers) =>
      fetch(`${b.base}/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie, ...headers },
        body: '{"title":"x"}',
      })
    assert.equal((await post({})).status, 403)
    assert.equal((await post({ 'x-harness-request': '1' })).status, 200)
    // another app on localhost:<other port> is "same-site" for cookies: refused
    assert.equal(
      (await post({ 'x-harness-request': '1', 'sec-fetch-site': 'same-site' })).status,
      403,
    )
    // sign out
    const out = await post({ 'x-harness-request': '1' }).then(() =>
      fetch(`${b.base}/logout`, { method: 'POST', headers: { cookie, 'x-harness-request': '1' } }),
    )
    assert.match(out.headers.get('set-cookie'), /Max-Age=0/)
  } finally {
    await b.close()
  }
})

test('A: token file is private, persistent, and replaced when others can read it', () => {
  const home = tmp()
  const t1 = loadToken(home)
  const file = path.join(home, TOKEN_FILE)
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.equal(loadToken(home), t1, 'kept across restarts')
  assert.equal(createAuth({ home }).token, t1)
  fs.chmodSync(file, 0o644)
  const warned = []
  const t2 = loadToken(home, (l) => warned.push(l))
  assert.notEqual(t2, t1)
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.ok(warned.length)
  // two harness homes on one host: different cookie names (cookies ignore the port)
  assert.notEqual(createAuth({ home }).cookie, createAuth({ home: tmp() }).cookie)
})

test('A: the host keeps the token over in-process restarts and registers its port', async () => {
  const root = tmp()
  fs.mkdirSync(path.join(root, 'plugins'))
  const saved = process.env.HARNESS_PLUGINS
  delete process.env.HARNESS_PLUGINS
  const host = await createHost({ root, home: path.join(root, 'harness-data') })
  try {
    const url = host.listening('http://127.0.0.1:45678')
    assert.match(url, /^http:\/\/127\.0\.0\.1:45678\/api\/login\?code=/)
    assert.ok(host.kernel.listenPorts().has(45678))
    const t = host.kernel.token
    await host.restart()
    assert.equal(host.kernel.token, t)
    assert.ok(host.kernel.auth.useCode(new URL(url).searchParams.get('code')))
  } finally {
    await host.stop()
    if (saved !== undefined) {
      process.env.HARNESS_PLUGINS = saved
    }
  }
})

test('A: PUT /config/env writes declared variables only, never ones that pick programs', async () => {
  const b = await boot({ plugins: ['llm'] })
  try {
    const put = (set) => b.api('PUT', '/config/env', { set })
    for (const key of [
      'PATH',
      'LD_PRELOAD',
      'NODE_OPTIONS',
      'PYTHONPATH',
      'BASH_ENV',
      'HTTPS_PROXY', // declared by llm, still hand-edit only
      'SANDBOX_RUN_ARGS',
      'SOMETHING_UNDECLARED',
    ]) {
      const r = await put({ [key]: 'x' })
      assert.equal(r.status, 400, key)
    }
    assert.equal((await put({ AZURE_API_KEY: 'k' })).status, 200, 'a declared secret')
    assert.equal((await put({ PORT: '9999' })).status, 200, 'a kernel variable')
    const file = fs.readFileSync(b.kernel.envPath, 'utf8')
    assert.match(file, /AZURE_API_KEY=k/)
    assert.doesNotMatch(file, /LD_PRELOAD/)
    // fields a manifest marks handEdit are refused too
    assert.match(
      envKeyRefusal('SANDBOX_PODMAN', [{ key: 'SANDBOX_PODMAN', handEdit: true }]),
      /editing/,
    )
    assert.equal(envKeyRefusal('SANDBOX_IMAGE', [{ key: 'SANDBOX_IMAGE' }]), null)
  } finally {
    await b.close()
  }
})

test('A: plugin settings marked handEdit (runArgs) cannot be changed through the API', async () => {
  const root = tmp()
  fs.mkdirSync(path.join(root, 'plugins'))
  fs.cpSync(path.resolve('plugins/sandbox-podman'), path.join(root, 'plugins/sandbox-podman'), {
    recursive: true,
  })
  fs.writeFileSync(
    path.join(root, 'harness.config.json'),
    JSON.stringify({ plugins: { enabled: ['sandbox-podman'] } }),
  )
  const saved = process.env.HARNESS_PLUGINS
  delete process.env.HARNESS_PLUGINS
  const host = await createHost({ root, home: path.join(root, 'harness-data') })
  const server = http.createServer((req, res) => host.handler(req, res, () => res.end()))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const put = (values) =>
    fetch(`${base}/config/plugins/sandbox-podman`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-harness-token': host.auth.token },
      body: JSON.stringify({ values }),
    })
  try {
    const bad = await put({ runArgs: ['--privileged', '-v', '/:/host'] })
    assert.equal(bad.status, 400)
    assert.match((await bad.json()).error.message, /runArgs.*editing/)
    assert.equal((await put({ memory: '2g' })).status, 200, 'other fields still save')
  } finally {
    server.close()
    await host.stop()
    if (saved !== undefined) {
      process.env.HARNESS_PLUGINS = saved
    }
  }
})

// ---------------------------------------------------------------------------------------- C, D

for (const mode of ['inproc', 'host:forger']) {
  test(`C/D (${mode}): no forged approvals, user events or actors`, async () => {
    const b = await boot({
      plugins: ['forger', 'approvals'],
      config: {
        plugins: {
          runtime: { forger: mode },
          // even with the operator's grant, only the plugin's own sessions
          grants: { forger: { approvals: { grant: ['forge_act'] } } },
        },
      },
    })
    try {
      const s = newSession(b)
      const tryIt = async (what) => (await run(b, s, 'forge_try', { what })).content
      assert.match(await tryIt('append-approval'), /written by the kernel only/)
      assert.match(await tryIt('append-user'), /"events.append" \(user\)/)
      assert.match(await tryIt('actor-user'), /"events.actor" \(user\)/)
      assert.match(await tryIt('dispatch-as-scheduler'), /"events.actor" \(scheduler\)/)
      assert.match(await tryIt('grant-foreign'), /was not created by forger/)
      assert.equal(await tryIt('actor-own'), 'ok')
      const own = events(b, s, 'forger.note').at(-1)
      assert.equal(own.actor, 'forger')
      assert.equal(own.origin, 'forger', 'the kernel stamps the writing plugin')
      assert.equal(events(b, s, 'approval').length, 0)
      assert.equal(events(b, s, 'user').length, 0)
    } finally {
      await b.close()
    }
  })
}

test("C: k.approvals.grant in the plugin's own session is honoured; plugin-written grants are not", async () => {
  const b = await boot({ plugins: ['forger', 'approvals'] })
  try {
    // ACT tools need approval in tools mode "off": a run that waits for the user is cancelled
    const actWithin = async (session) => {
      const ac = new AbortController()
      const t = setTimeout(() => ac.abort(), 400)
      const r = await run(b, session, 'forge_act', {}, { signal: ac.signal })
      clearTimeout(t)
      return r
    }
    const out = (await run(b, newSession(b), 'forge_try', { what: 'grant-own' })).content
    const console_ = out.replace(/^ok /, '')
    const ev = events(b, console_, 'approval').at(-1)
    assert.equal(ev.actor, 'kernel')
    assert.equal(ev.origin, undefined)
    assert.equal(ev.payload.by, 'forger')
    assert.equal((await actWithin(console_)).content, 'acted', 'kernel grant honoured')

    // an old log may hold a plugin-written approval: it grants nothing
    const legacy = newSession(b)
    b.kernel.store
      .open(legacy)
      .append('approval', { granted: true, remember: true, tool: 'forge_act' }, { actor: 'forger' })
    assert.notEqual((await actWithin(legacy)).content, 'acted')
  } finally {
    await b.close()
  }
})

test('C: outside the kernel process, approvals.grant needs an operator grant', async () => {
  const runGrant = async (config) => {
    const b = await boot({ plugins: ['forger'], config })
    try {
      return (await run(b, newSession(b), 'forge_try', { what: 'grant-own' })).content
    } finally {
      await b.close()
    }
  }
  const runtime = { forger: 'host:forger' }
  assert.match(await runGrant({ plugins: { runtime } }), /needs an operator grant/)
  assert.match(
    await runGrant({
      plugins: { runtime, grants: { forger: { approvals: { grant: ['forge_act'] } } } },
    }),
    /^ok \S+/,
  )
})

test('C: sandbox-console as a plugin host without the operator grant still works (asks instead)', async () => {
  const b = await boot({
    plugins: ['sandbox-local', 'sandbox-console'],
    config: { plugins: { runtime: { 'sandbox-console': 'host:console' } } },
  })
  try {
    const info = await b.api('GET', '/sandbox-console/info')
    assert.equal(info.status, 200, info.text)
    assert.equal(
      events(b, info.json.session, 'approval').length,
      0,
      'no grant without the operator',
    )
  } finally {
    await b.close()
  }
})

// ------------------------------------------------------------------------------------------ E

test('E: assets() stays inside the plugin folder (paths and symlinks)', () => {
  const dir = tmp()
  fs.mkdirSync(path.join(dir, 'ui'))
  fs.symlinkSync('/etc', path.join(dir, 'escape'))
  assert.equal(containedDir(dir, 'ui'), fs.realpathSync(path.join(dir, 'ui')))
  assert.throws(() => containedDir(dir, '/etc'), /outside/)
  assert.throws(() => containedDir(dir, '../'), /outside/)
  assert.throws(() => containedDir(dir, 'escape'), /outside/)
  assert.throws(() => containedDir(dir, 'missing'), /does not exist/)
})

test('E: a plugin cannot point assets at a folder outside it', async () => {
  const b = await boot({ plugins: ['caps-demo'] })
  try {
    const k = b.kernel.api('caps-demo', {
      manifest: { ...b.kernel.plugins.get('caps-demo').manifest, capabilities: { assets: true } },
    })
    assert.throws(() => k.assets(os.homedir()), /outside the plugin folder/)
    assert.throws(() => k.assets('../../..'), /outside the plugin folder/)
  } finally {
    await b.close()
  }
})
