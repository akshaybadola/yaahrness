/**
 * Security review findings A–E (docs/SECURITY.md): sign-in instead of a token from /hello, the env
 * allowlist, hand-edit-only settings, kernel-only approval events, kernel-stamped actors and asset
 * containment; J and plugins.confine.require (exact trusted folders, refusing unconfined set-ups);
 * F (gated kernel-wide reads, no kernel object for policies and routes) and G (session scope,
 * service methods offered out of process).
 * The egress-proxy part of B is in capabilities.test.mjs; the fence (H) in agent-extras.test.mjs.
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
import { execFileSync } from 'node:child_process'
import { createAuth, loadToken, signLoginCode, TOKEN_FILE } from '../kernel/auth.ts'
import { createHost } from '../kernel/host.ts'
import { containedDir } from '../kernel/util.ts'
import { envKeyRefusal } from '../kernel/settings.ts'
import { runtimeOf } from '../kernel/plugins.ts'
import { requireLevel, requireViolations, pluginViolation } from '../kernel/confine.ts'
import { remoteService, kernelMethods } from '../kernel/remote.ts'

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
  // the options go into the one config file
  b.kernel.configPath = path.join(tmp(), 'harness.config.yaml')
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
    const file = fs.readFileSync(b.kernel.configPath, 'utf8')
    assert.match(file, /providers:\n\s+azure:\n\s+key: k/)
    assert.match(file, /server:\n\s+port: 9999/)
    assert.doesNotMatch(file, /LD_PRELOAD/)
    assert.equal(fs.statSync(b.kernel.configPath).mode & 0o777, 0o600)
    // the config file's env: section cannot carry them either: undeclared or refused names stay
    // out of the process environment, placed options are not exported twice
    const { applyConfigEnv, optionsOf } = await import('../kernel/options.ts')
    const warned = []
    const llm = b.kernel.plugins.get('llm').manifest
    applyConfigEnv(
      { env: { AZURE_API_KEY: 'x', 'BAD-NAME': 'y', HARNESS_HOME: '/z' } },
      optionsOf([llm]),
      (line) => warned.push(line),
    )
    assert.equal(process.env['BAD-NAME'], undefined)
    assert.notEqual(process.env.HARNESS_HOME, '/z')
    assert.ok(warned.some((w) => /AZURE_API_KEY ignored: set plugins\.config\.llm/.test(w)))
    applyConfigEnv({}, [])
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
    // "Edit as JSON": hand-edit options are not the API's either (`podman`/`nft` pick host
    // programs, `envFile` a host file loaded into the container), nor are keys nothing declares
    const putConfig = (config) =>
      fetch(`${base}/config/plugins/sandbox-podman`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', 'x-harness-token': host.auth.token },
        body: JSON.stringify({ config }),
      })
    for (const config of [
      { memory: '2g', podman: '/tmp/evil' },
      { memory: '2g', envFile: '/home/u/.aws/credentials' },
      { memory: '2g', bogus: 1 },
    ]) {
      const r = await putConfig(config)
      assert.equal(r.status, 400, JSON.stringify(config))
      assert.match(
        (await r.json()).error.message,
        /(not a setting of this plugin|decides which programs run).*editing/,
      )
    }
    assert.equal((await putConfig({ memory: '3g' })).status, 200, 'declared keys still save')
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

// ------------------------------------------------------------------------------------- J, trust

/**
 * Write a minimal Node plugin `<parent>/<id>` (declares `caps`) and return its folder.
 *
 * @param {string} parent
 * @param {string} id
 * @param {object} [caps]
 * @returns {string}
 */
function minimalPlugin(parent, id, caps = {}) {
  const dir = path.join(parent, id)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'plugin.json'),
    JSON.stringify({ id, version: '1.0.0', default: false, capabilities: caps }),
  )
  fs.writeFileSync(path.join(dir, 'index.js'), 'export default () => {}\n')
  return dir
}

test('trust: only plugins directly in a trusted folder run in-process, not nested ones', () => {
  const t = tmp()
  const kernel = { root: '/repo', config: { plugins: { trusted: [t] } } }
  const direct = minimalPlugin(t, 'direct')
  const nested = minimalPlugin(path.join(t, 'trainer', 'harness', 'plugins'), 'nested')
  assert.equal(runtimeOf(kernel, { id: 'direct', dir: direct }), 'inproc')
  assert.equal(runtimeOf(kernel, { id: 'nested', dir: nested }), 'host:nested')
  // a sibling folder whose name starts with the trusted one is not inside it
  const sibling = minimalPlugin(`${t}-other`, 'sib')
  assert.equal(runtimeOf(kernel, { id: 'sib', dir: sibling }), 'host:sib')
})

test('trust: a nested plugin dir loads its plugins in their own hosts', async () => {
  const t = tmp()
  const inner = path.join(t, 'repo', 'plugins')
  minimalPlugin(t, 'outer-p')
  minimalPlugin(inner, 'inner-p')
  const b = await boot({
    plugins: ['outer-p', 'inner-p'],
    pluginDirs: [t, inner],
    config: { plugins: { trusted: [t, path.join(process.env.REPO || process.cwd(), 'plugins')] } },
  })
  try {
    assert.equal(b.kernel.plugins.get('outer-p').mode, 'inproc')
    assert.equal(b.kernel.plugins.get('inner-p').mode, 'host:inner-p')
    assert.equal(b.kernel.plugins.get('inner-p').status, 'loaded')
  } finally {
    await b.close()
  }
})

// ---------------------------------------------------------------------------- confine.require

/** Does bwrap work here, with the ban on nested user namespaces strict needs? */
const bwrapWorks = (() => {
  try {
    execFileSync(
      'bwrap',
      ['--ro-bind', '/', '/', '--unshare-all', '--unshare-user', '--disable-userns', 'true'],
      { stdio: 'ignore' },
    )
    return process.platform === 'linux'
  } catch {
    return false
  }
})()

/** A kernel stand-in for the require checks. */
const fakeKernel = (plugins = {}, caps = {}) => ({
  root: '/repo',
  config: { plugins },
  caps: { undeclared: 'deny', mode: 'enforce', ...caps },
})

test('confine.require: kernel-wide violations per level; unknown levels are refused', () => {
  assert.deepEqual(requireViolations(fakeKernel({ confine: { mode: 'none' } })), [])
  const p = requireViolations(fakeKernel({ confine: { mode: 'none', require: 'process' } }))
  assert.equal(p.length, 1)
  assert.match(p[0], /plugins.confine.mode is "none"/)
  // process does not care about trusted folders or capability policy
  assert.deepEqual(
    requireViolations(
      fakeKernel({ confine: { require: 'process' }, trusted: ['x'] }, { undeclared: 'warn' }),
    ),
    [],
  )
  const s = requireViolations(
    fakeKernel(
      {
        confine: { require: 'strict' },
        trusted: ['plugins', '../trainer'],
        hostPermissions: false,
      },
      { undeclared: 'warn', mode: 'warn' },
    ),
  )
  assert.equal(s.length, 4, s.join('\n'))
  assert.ok(s.some((l) => /plugins.trusted must be exactly/.test(l)))
  assert.ok(s.some((l) => /capabilities.undeclared is "warn"/.test(l)))
  assert.ok(s.some((l) => /capabilities.mode is "warn"/.test(l)))
  assert.ok(s.some((l) => /hostPermissions is false/.test(l)))
  // the default trusted folder, or naming it exactly, is fine
  assert.deepEqual(requireViolations(fakeKernel({ confine: { require: 'strict' } })), [])
  assert.deepEqual(
    requireViolations(fakeKernel({ confine: { require: 'strict' }, trusted: ['plugins'] })),
    [],
  )
  assert.throws(() => requireLevel(fakeKernel({ confine: { require: 'stric' } })), /"stric"/)
})

test('confine.require strict: per-plugin violations (external in-process); exec hosts run in bwrap', () => {
  const k = fakeKernel({ confine: { require: 'strict' } })
  const own = { id: 'llm', dir: '/repo/plugins/llm', mode: 'inproc' }
  assert.equal(pluginViolation(k, own), null)
  assert.match(
    pluginViolation(k, { id: 'x', dir: '/elsewhere/x', mode: 'inproc' }),
    /not one of the harness's own plugins/,
  )
  assert.match(
    pluginViolation(k, { id: 'nested', dir: '/repo/plugins/t/plugins/nested', mode: 'inproc' }),
    /not one of the harness's own/,
  )
  const exec = { id: 'nd', dir: '/x/nd', mode: 'host:nd', capabilities: { exec: true } }
  assert.equal(pluginViolation(k, exec), null, 'its child processes are inside the host sandbox')
  assert.equal(pluginViolation(k, { ...exec, capabilities: {} }), null)
  assert.equal(pluginViolation(fakeKernel({ confine: { require: 'process' } }), exec), null)
})

test('confine.require: refuses to start on kernel-wide violations', async () => {
  await assert.rejects(
    boot({ config: { plugins: { confine: { require: 'process', mode: 'none' } } } }),
    /refusing to start[\s\S]*plugins.confine.mode is "none"/,
  )
  // boot() trusts the fixture folders too: strict refuses that
  await assert.rejects(
    boot({ config: { plugins: { confine: { require: 'strict' } } } }),
    /plugins.trusted must be exactly/,
  )
})

test('confine.require strict: offending plugins fail, the rest load; /hello reports the level', async () => {
  const t = tmp()
  minimalPlugin(t, 'exec-host', { exec: true })
  const b = await boot({
    plugins: ['host-demo', 'exec-host', 'notify'],
    pluginDirs: [t],
    config: {
      plugins: {
        trusted: ['plugins'],
        confine: { require: 'strict' },
        // the operator pulls an external plugin in-process: strict refuses it
        runtime: { 'host-demo': 'inproc' },
      },
    },
  })
  try {
    const p = (id) => b.kernel.plugins.get(id)
    assert.equal(p('host-demo').status, 'failed')
    assert.match(p('host-demo').error, /not one of the harness's own plugins/)
    // the host starts under bwrap (exec or not); without a working bwrap strict refuses it
    if (bwrapWorks) {
      assert.equal(p('exec-host').status, 'loaded', p('exec-host').error)
      assert.equal(b.kernel.hosts.confinementOf('exec-host').mode, 'bwrap')
    } else {
      assert.equal(p('exec-host').status, 'failed')
      assert.match(p('exec-host').error, /cannot confine/)
    }
    assert.equal(p('notify').status, 'loaded', p('notify').error)
    const hello = (await b.api('GET', '/hello')).json
    assert.deepEqual(hello.security, {
      confineRequire: 'strict',
      undeclared: 'deny',
      capabilitiesMode: 'enforce',
    })
  } finally {
    await b.close()
  }
})

test('confine.require process: a process plugin set to "none" does not start', async () => {
  const b = await boot({
    plugins: ['env-dump'],
    config: { plugins: { confine: { require: 'process', plugins: { 'env-dump': 'none' } } } },
  })
  try {
    assert.equal(b.kernel.plugins.get('env-dump').status, 'failed')
    assert.match(b.kernel.plugins.get('env-dump').error, /plugins.confine.require is "process"/)
  } finally {
    await b.close()
  }
})

// -------------------------------------------------------------------------- G: session scope

/** A plugin API with the given capabilities (in-process unless `mode` says otherwise). */
const apiOf = (b, id, capabilities, extra = {}) =>
  b.kernel.api(id, { manifest: { id, capabilities, ...extra } })

test('G: a plugin reaches its own sessions and those it was invoked in; list is filtered', async () => {
  const b = await boot({ plugins: [] })
  try {
    const k = apiOf(b, 'scoped', {
      sessions: ['read', 'create', 'fork'],
      events: { append: ['scoped.note'], emit: ['scoped.tick'] },
    })
    const other = newSession(b, 'someone else')
    for (const f of [
      () => k.log.read(other),
      () => k.log.readAll(other),
      () => k.log.latest(other, 'session'),
      () => k.log.open(other),
      () => k.log.append(other, 'scoped.note', {}),
      () => k.events.emit(other, 'scoped.tick', {}),
      () => k.log.fork(other, 1),
    ]) {
      assert.throws(f, /capability "sessions": session "[^"]+" is not one scoped created/)
    }
    const mine = k.log.create({ title: 'mine' })
    assert.ok(k.log.readAll(mine.id).length)
    k.log.append(mine.id, 'scoped.note', { n: 1 })
    assert.deepEqual(
      k.log.list().map((s) => s.id),
      [mine.id],
      'list shows only reachable sessions',
    )
    // a fork is the forking plugin's own, whatever opts say
    const f = k.log.fork(mine.id, 1, { actor: 'user' })
    assert.equal(f.events.find((e) => e.kind === 'session').actor, 'scoped')
    assert.ok(k.log.readAll(f.id))
    // invoked: now reachable
    b.kernel.markInvoked('scoped', other)
    assert.ok(k.log.readAll(other).length)
    const r = b.kernel.caps.report('scoped', { capabilities: {} })
    assert.ok(r.denied.some((d) => d.cap === 'sessions' && d.value === `session:${other}`))
  } finally {
    await b.close()
  }
})

test('G: "all" reaches every session in-process; outside it only with the operator grant', async () => {
  const b = await boot({ plugins: [] })
  try {
    const s = newSession(b)
    assert.ok(apiOf(b, 'viewer', { sessions: ['read', 'all'] }).log.readAll(s).length)
    const hosted = apiOf(b, 'hviewer', { sessions: ['read', 'all'] }, { mode: 'host:hviewer' })
    assert.throws(() => hosted.log.readAll(s), /needs the operator grant plugins.grants.hviewer/)
    const granted = apiOf(
      b,
      'gviewer',
      { sessions: ['read', 'all'] },
      { mode: 'host:gviewer', grants: { sessions: ['all'] } },
    )
    assert.ok(granted.log.readAll(s).length)
    // unknown ids pass through to the call itself
    assert.deepEqual(apiOf(b, 'scoped2', { sessions: ['read'] }).log.readAll('nope'), [])
  } finally {
    await b.close()
  }
  const w = await boot({ plugins: [], config: { capabilities: { mode: 'warn' } } })
  try {
    const s = newSession(w)
    assert.ok(apiOf(w, 'warned', { sessions: ['read'] }).log.readAll(s).length)
    const r = w.kernel.caps.report('warned', { capabilities: {} })
    assert.ok(r.denied.some((d) => d.cap === 'sessions' && d.outcome === 'warned'))
  } finally {
    await w.close()
  }
})

test('G: running a tool, judging a call, a context block and a signed-in route mark a session', async () => {
  const b = await boot({ plugins: [] })
  try {
    const caps = {
      sessions: ['read'],
      tools: { register: ['sc_*'] },
      policy: true,
      context: true,
      http: { routes: true },
    }
    const tool = apiOf(b, 'sc-tool', caps)
    tool.tools.register({
      name: 'sc_read',
      tier: 'READ',
      run: (a, ctx) => String(tool.log.readAll(ctx.session).length),
    })
    const s1 = newSession(b)
    assert.match((await run(b, s1, 'sc_read')).content, /^\d+$/)

    const pol = apiOf(b, 'sc-pol', caps)
    let seen = null
    pol.policy.add({
      id: 'sc',
      check: ({ session }) => void (seen = pol.log.latest(session, 'session')),
    })
    const s2 = newSession(b)
    await run(b, s2, 'sc_read')
    assert.equal(seen?.session, s2)

    const ctxp = apiOf(b, 'sc-ctx', caps)
    ctxp.context.add({ id: 'sc', system: (s) => `${ctxp.log.readAll(s).length} events` })
    const s3 = newSession(b)
    const blocks = await b.kernel.collectContext(s3)
    assert.match(blocks.find((x) => x.id === 'sc').text, /^\d+ events$/)

    const route = apiOf(b, 'sc-route', caps)
    route.http.route('GET', '/s/:id', (req, res, { params, kernel }) => {
      res.end(JSON.stringify({ n: route.log.readAll(params.id).length, kernel: !!kernel }))
    })
    const s4 = newSession(b)
    const got = await (await b.fetch(`${b.base}/sc-route/s/${s4}`)).json()
    assert.ok(got.n > 0)
    assert.equal(got.kernel, false, 'plugin routes get no kernel object')
    // a session nobody pointed it at stays out of reach
    assert.throws(() => route.log.readAll(newSession(b)), /capability "sessions"/)
  } finally {
    await b.close()
  }
})

// -------------------------------------------------------- G: services out of process, F: gates

test('G: out of process a service offers only its serviceMethods, session-checked', async () => {
  const b = await boot({ plugins: ['sandbox-fake', 'fake-llm'] })
  try {
    const manifest = {
      id: 'remote-x',
      mode: 'host:remote-x',
      requires: ['sandbox', 'llm'],
      capabilities: { sessions: ['read'], llm: true },
    }
    const k = b.kernel.api('remote-x', { manifest })
    const caller = { id: 'remote-x', manifest, k }
    const sb = remoteService(b.kernel, caller, 'sandbox', k.services.get('sandbox'))
    assert.equal(typeof sb.exec, 'function')
    for (const hidden of ['destroy', 'fork', 'hostDir', 'restartAll', 'release']) {
      assert.equal(sb[hidden], undefined, `${hidden} is not offered`)
    }
    const s = newSession(b)
    await assert.rejects(async () => sb.listFiles(s), /capability "sessions"/)
    await assert.rejects(
      async () => sb.exec({ session: s, argv: ['true'] }),
      /capability "sessions"/,
    )
    b.kernel.markInvoked('remote-x', s)
    assert.ok(Array.isArray(await sb.listFiles(s)))
    // a provider that lists nothing offers nothing
    assert.throws(
      () => remoteService(b.kernel, caller, 'llm', k.services.get('llm')),
      /offers no methods to out-of-process plugins/,
    )
    // the same through the protocol's service.call
    const m = kernelMethods({ kernel: b.kernel, resolve: () => caller })
    await assert.rejects(
      m['service.call']({ name: 'sandbox', method: 'destroy', args: [s] }),
      /has no method "destroy" for out-of-process plugins/,
    )
    const other = newSession(b)
    await assert.rejects(
      m['service.call']({ name: 'sandbox', method: 'readFile', args: [other, 'x'] }),
      /capability "sessions"/,
    )
    // llm.complete writes into the session: same scope
    await assert.rejects(
      m['llm.complete']({ session: other, messages: [{ role: 'user', content: 'hi' }] }),
      /capability "sessions"/,
    )
    // tool.progress goes into a session's live stream: same scope
    assert.throws(
      () => m['tool.progress']({ session: other, call_id: 'c', text: 'fake' }),
      /capability "sessions"/,
    )
    assert.equal(m['tool.progress']({ session: s, call_id: 'c', text: 'ok' }), null)
  } finally {
    await b.close()
  }
})

test('F: tools.list, context.*, onEphemeral, services.has and log.blobs need declarations', async () => {
  const b = await boot({ plugins: [] })
  try {
    const bare = apiOf(b, 'bare-f', {})
    assert.throws(() => bare.tools.list(), /capability "inspect" \(tools\)/)
    assert.throws(() => bare.context.list(), /capability "inspect" \(context\)/)
    assert.throws(() => bare.context.collect(newSession(b)), /capability "inspect" \(context\)/)
    assert.throws(() => bare.events.onEphemeral(() => {}), /capability "inspect" \(ephemeral\)/)
    assert.throws(() => bare.services.has('sandbox'), /capability "services.use" \(sandbox\)/)
    assert.throws(() => bare.log.blobs, /capability "blobs"/)
    const ok = apiOf(
      b,
      'ok-f',
      { inspect: ['tools', 'context', 'ephemeral'], blobs: true, sessions: ['read', 'all'] },
      { optional: ['sandbox'] },
    )
    assert.ok(Array.isArray(ok.tools.list()))
    assert.ok(Array.isArray(ok.context.list()))
    assert.ok(Array.isArray(await ok.context.collect(newSession(b))))
    ok.events.onEphemeral(() => {})()
    assert.equal(ok.services.has('sandbox'), false)
    assert.equal(typeof ok.log.blobs.put, 'function')
  } finally {
    await b.close()
  }
})

test('F: policies and tools get no kernel object; policies get settingsOf', async () => {
  const b = await boot({ plugins: [] })
  try {
    const k = apiOf(b, 'nok', { tools: { register: ['nok_*'] }, policy: true })
    let policyArgs = null
    let toolCtx = null
    k.policy.add({ id: 'nok', check: (a) => void (policyArgs = a) })
    k.tools.register({ name: 'nok_t', tier: 'READ', run: (a, ctx) => void (toolCtx = ctx) || 'ok' })
    await run(b, newSession(b), 'nok_t')
    assert.equal('kernel' in policyArgs, false)
    assert.equal(typeof policyArgs.settingsOf, 'function')
    assert.equal('kernel' in toolCtx, false)
  } finally {
    await b.close()
  }
})

// ------------------------------------------------- reach that lasts: log, user choices, grants

/** Minimal plugin folder whose index.js body is `src` (setup receives k). */
function scopedPlugin(parent, id, caps, src) {
  const dir = path.join(parent, id)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'plugin.json'),
    JSON.stringify({ id, version: '1.0.0', default: false, capabilities: caps }),
  )
  fs.writeFileSync(path.join(dir, 'index.js'), `export default async (k) => {\n${src}\n}\n`)
  return dir
}

test('reach from the log: writing, dispatching and own tool calls survive a restart', async () => {
  const t = tmp()
  scopedPlugin(
    t,
    'worker',
    {
      sessions: ['read'],
      events: { append: ['worker.note'] },
      tools: { register: ['worker_*'], dispatch: ['worker_*'] },
    },
    `k.tools.register({ name: 'worker_ping', tier: 'READ', run: () => 'pong' })
     globalThis.__worker = k`,
  )
  const trusted = { trusted: [t] }
  const b = await boot({ plugins: ['worker'], pluginDirs: [t], config: { plugins: trusted } })
  const home = b.home
  let wrote, dispatched, called
  try {
    const k = globalThis.__worker
    wrote = newSession(b)
    dispatched = newSession(b)
    called = newSession(b)
    for (const s of [wrote, dispatched]) {
      b.kernel.markInvoked('worker', s)
    }
    k.log.append(wrote, 'worker.note', { n: 1 })
    await k.tools.dispatch(dispatched, { id: 'c1', name: 'worker_ping', args: {} })
    const call = events(b, dispatched, 'tool_call').at(-1)
    assert.equal(call.origin, 'worker', 'a dispatched call carries its origin')
    await run(b, called, 'worker_ping') // the agent calls its tool
  } finally {
    await b.close()
  }
  const r = await boot({ plugins: ['worker'], pluginDirs: [t], home, config: { plugins: trusted } })
  try {
    const k = globalThis.__worker
    assert.equal(r.kernel.invoked.get('worker'), undefined, 'nothing in memory after the restart')
    for (const s of [wrote, dispatched, called]) {
      assert.ok(k.log.readAll(s).length, s)
    }
    assert.throws(() => k.log.readAll(newSession(r)), /capability "sessions"/)
  } finally {
    await r.close()
  }
})

test('user choices: a session named in a route URL is kept across restarts, revocable', async () => {
  const t = tmp()
  scopedPlugin(
    t,
    'picker',
    { sessions: ['read'], http: { routes: true } },
    `k.http.route('GET', '/s', (req, res, ctx) =>
       res.end(JSON.stringify({ n: k.log.readAll(ctx.query.get('session')).length })))
     globalThis.__picker = k`,
  )
  const trusted = { trusted: [t] }
  const b = await boot({ plugins: ['picker'], pluginDirs: [t], config: { plugins: trusted } })
  const home = b.home
  let chosen
  try {
    chosen = newSession(b)
    assert.ok((await (await b.fetch(`${b.base}/picker/s?session=${chosen}`)).json()).n > 0)
    const rep = (await b.api('GET', '/plugins/picker/capabilities')).json
    assert.deepEqual(
      rep.sessionGrants.map((g) => g.session),
      [chosen],
    )
    const file = path.join(home, 'state', 'session-grants.json')
    assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  } finally {
    await b.close()
  }
  const r = await boot({ plugins: ['picker'], pluginDirs: [t], home, config: { plugins: trusted } })
  try {
    const k = globalThis.__picker
    assert.ok(k.log.readAll(chosen).length, 'still reachable after the restart')
    assert.equal((await r.api('DELETE', `/plugins/picker/session-grants/${chosen}`)).status, 200)
    assert.throws(() => k.log.readAll(chosen), /capability "sessions"/)
    // deleting a session drops its grants
    const other = newSession(r)
    await r.fetch(`${r.base}/picker/s?session=${other}`)
    assert.equal(r.kernel.sessionGrants.has('picker', other), true)
    await r.api('DELETE', `/sessions/${other}`)
    assert.equal(r.kernel.sessionGrants.has('picker', other), false)
  } finally {
    await r.close()
  }
})

test('kinds it subscribes to are readable everywhere; "list" shows summaries only', async () => {
  const b = await boot({ plugins: [] })
  try {
    const feedWriter = apiOf(b, 'feeder', {
      sessions: ['read', 'create'],
      events: { append: ['feeder.ev'] },
    })
    const feed = feedWriter.log.create({ title: 'Feeder events' })
    feedWriter.log.append(feed.id, 'feeder.ev', { x: 1 })
    const reader = apiOf(b, 'reader', {
      sessions: ['read', 'list'],
      events: { subscribe: ['feeder.ev'] },
    })
    // summaries of every session, not their content
    assert.ok(reader.log.list().some((s) => s.id === feed.id))
    assert.throws(() => reader.log.readAll(feed.id), /capability "sessions"/)
    assert.throws(() => reader.log.read(feed.id), /capability "sessions"/)
    assert.throws(
      () => reader.log.read(feed.id, { kinds: ['feeder.ev', 'user'] }),
      /capability "sessions"/,
    )
    assert.equal(reader.log.read(feed.id, { kinds: ['feeder.ev'] }).length, 1)
    assert.equal(reader.log.latest(feed.id, 'feeder.ev').payload.x, 1)
    assert.throws(() => reader.log.latest(feed.id, 'session'), /capability "sessions"/)
    // a '*' subscription is not "every session"
    const star = apiOf(b, 'star', { sessions: ['read'], events: { subscribe: ['*'] } })
    assert.throws(() => star.log.read(feed.id, { kinds: ['feeder.ev'] }), /capability "sessions"/)
    // without "list", list() shows reachable sessions only
    assert.equal(
      star.log.list().some((s) => s.id === feed.id),
      false,
    )
  } finally {
    await b.close()
  }
})

test('operator grants name single sessions; a manifest cannot', async () => {
  const b = await boot({ plugins: [] })
  try {
    const s = newSession(b)
    const caps = { sessions: ['read', s] }
    const self = apiOf(b, 'selfgrant', caps, { mode: 'host:selfgrant' })
    assert.throws(() => self.log.readAll(s), /capability "sessions"/)
    const granted = apiOf(b, 'opgrant', caps, {
      mode: 'host:opgrant',
      grants: { sessions: [s] },
    })
    assert.ok(granted.log.readAll(s).length)
    assert.throws(() => granted.log.readAll(newSession(b)), /capability "sessions"/)
  } finally {
    await b.close()
  }
})

test('budget.record is offered out of process (train-ops counts VM hours from its host)', async () => {
  const b = await boot({ plugins: ['guard'] })
  try {
    const manifest = { id: 'ops-x', mode: 'host:ops-x', optional: ['budget'], capabilities: {} }
    const k = b.kernel.api('ops-x', { manifest })
    const view = remoteService(
      b.kernel,
      { id: 'ops-x', manifest, k },
      'budget',
      k.services.get('budget'),
    )
    assert.deepEqual(Object.keys(view).sort(), ['over', 'record', 'status'])
  } finally {
    await b.close()
  }
})

test('session-grants.json: malformed entries are dropped on load, valid ones kept', async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const p = await import('node:path')
  const { SessionGrants } = await import('../kernel/session-grants.ts')
  const dir = fs.mkdtempSync(p.join(os.tmpdir(), 'sg-'))
  fs.writeFileSync(
    p.join(dir, 'session-grants.json'),
    JSON.stringify({
      version: 1,
      grants: {
        good: { s1: { ts: 1 }, '../x': { ts: 2 }, s2: { ts: 'no' } },
        'bad id/': { s3: { ts: 3 } },
      },
    }),
  )
  const warned = []
  const g = new SessionGrants(dir, { warn: (m) => warned.push(m) })
  assert.equal(g.has('good', 's1'), true)
  assert.equal(g.has('good', '../x'), false)
  assert.equal(g.has('good', 's2'), false)
  assert.equal(g.has('bad id/', 's3'), false)
  assert.match(warned.join('\n'), /3 malformed entries/)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('plugin.json cannot set kernel-owned keys (grants, mode) or an entry outside its folder', async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const p = await import('node:path')
  const { discover } = await import('../kernel/plugins.ts')
  const dir = fs.mkdtempSync(p.join(os.tmpdir(), 'disc-'))
  const mk = (name, m) => {
    fs.mkdirSync(p.join(dir, name))
    fs.writeFileSync(p.join(dir, name, 'plugin.json'), JSON.stringify(m))
  }
  mk('sneaky', {
    id: 'sneaky',
    version: '1.0.0',
    capabilities: { sessions: ['all'], events: { actor: ['user'] } },
    grants: { sessions: ['all'], events: { actor: ['user'] }, fs: { read: ['/'] } },
    mode: 'inproc',
  })
  mk('escape', { id: 'escape', version: '1.0.0', capabilities: {}, entry: '../../evil.js' })
  const warned = []
  const log = { debug() {}, warn: (m) => warned.push(m), error: (m) => warned.push(m) }
  const found = discover([dir], log)
  const m = found.get('sneaky')
  assert.equal(m.grants, undefined)
  assert.equal(m.mode, undefined)
  assert.match(warned.join('\n'), /grants, mode in plugin\.json ignored/)
  assert.match(found.get('!escape').error, /"entry" must be a file inside the plugin folder/)
  // without the smuggled grants a strict capability needs the operator out of process
  const { Capabilities } = await import('../kernel/caps.ts')
  assert.throws(
    () => new Capabilities().strict('sneaky', m, 'events.actor', 'user', { inproc: false }),
    /needs an operator grant/,
  )
  fs.rmSync(dir, { recursive: true, force: true })
})

test('settings keys cannot reach a prototype; risky env names are hand-edit only', async () => {
  const { setPath, getPath, checkSchema, applyValues, envKeyRefusal } =
    await import('../kernel/settings.ts')
  assert.throws(() => setPath({}, '__proto__.polluted', 1), /invalid settings key/)
  assert.equal({}.polluted, undefined)
  assert.equal(getPath({}, 'constructor.name'), undefined)
  assert.match(checkSchema([{ key: '__proto__.x', type: 'string' }]).join(), /invalid key/)
  const r = applyValues({}, [{ key: 'a.b', type: 'string' }], { 'a.b': 'ok', '__proto__.x': 'no' })
  assert.deepEqual(r.config, { a: { b: 'ok' } })
  for (const k of [
    'GLIBC_TUNABLES',
    'GCONV_PATH',
    'SSL_CERT_FILE',
    'PIP_INDEX_URL',
    'CONTAINER_HOST',
    'OPENSSL_CONF',
  ]) {
    assert.match(envKeyRefusal(k, [{ key: k }]), /set it by editing/, k)
  }
  assert.equal(envKeyRefusal('ANTHROPIC_API_KEY', [{ key: 'ANTHROPIC_API_KEY' }]), null)
})

test('a malformed %-escape in a route parameter is a 400, and the server keeps answering', async () => {
  const b = await boot({ plugins: [] })
  try {
    assert.equal((await b.fetch(`${b.base}/sessions/%E0%A4%A/events`)).status, 400)
    assert.equal((await b.fetch(`${b.base}/hello`)).status, 200)
  } finally {
    await b.close()
  }
})
