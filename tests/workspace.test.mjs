/**
 * Workspaces: the workspace plugin and the plugins that read their section of a chat's workspace
 * (sandbox-podman mounts and limits, sandbox-files rules, sandbox-git repos, agent-loop plugin
 * switches, sandbox-egress extra domains with a per-chat proxy credential), on the podman stub.
 *
 * Example:
 *   REPO=$PWD node --test tests/workspace.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { boot, newSession, events, until, allowAll, REPO } from './helpers.mjs'
import { layer } from '../sdk/workspace.ts'
import { normalizeLimits, memBytes } from '../plugins/sandbox-podman/limits.ts'
import { createStore } from '../plugins/workspace/store.ts'

const P = [
  'workspace',
  'llm',
  'agent-loop',
  'sandbox-podman',
  'sandbox-files',
  'sandbox-git',
  'code-exec',
]
/** Dispatch a tool call as the agent would. */
const run = (b, s, name, args) =>
  b.kernel.tools.dispatch(s, { id: 'c' + Math.random().toString(36).slice(2, 7), name, args })
/** Run a shell command in the session's sandbox. */
const bash = async (b, s, command) => (await run(b, s, 'bash', { command })).content
/** `podman run` argument lists of a session's container. */
const runs = (b, s) =>
  b.stubArgv().filter((a) => a[0] === 'run' && a.join(' ').includes(`chatsbx-${s}`))
/** Post a user event. */
const post = (b, s, kind, payload) => b.api('POST', `/sessions/${s}/events`, { kind, payload })
/** Save a workspace through the API. */
const save = (b, id, sections, title) =>
  b.api('PUT', `/workspace/workspaces/${id}`, { title: title || id, sections })

/** A host folder with data/sandi/x.csv and a git repo proj. */
function hostFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-root-'))
  const git = (...args) =>
    execFileSync('git', ['-C', path.join(root, 'proj'), ...args], { encoding: 'utf8' })
  fs.mkdirSync(path.join(root, 'proj'))
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'u@h')
  git('config', 'user.name', 'u')
  fs.writeFileSync(path.join(root, 'proj', 'a.txt'), 'v1\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'c1')
  fs.mkdirSync(path.join(root, 'data', 'sandi'), { recursive: true })
  fs.writeFileSync(path.join(root, 'data', 'sandi', 'x.csv'), 'a,b\n1,2\n')
  fs.mkdirSync(path.join(root, 'data', 'other'), { recursive: true })
  return root
}

/** Boot every managed plugin with roots in the fixture. */
async function bootWith(root, plugins = P, extra = {}) {
  const b = await boot({
    plugins,
    stub: true,
    ...extra,
    config: {
      plugins: {
        config: {
          'sandbox-git': { roots: [{ name: 'src', path: root }] },
          'sandbox-podman': { mountRoots: [{ name: 'data', path: path.join(root, 'data') }] },
        },
      },
    },
  })
  allowAll(b)
  return b
}

test('layer: the chat wins only with an event newer than the workspace pick', () => {
  const ws = { id: 'w', since: 10, value: { a: 1 } }
  assert.deepEqual(layer(null, null), { from: 'none', value: undefined })
  assert.equal(layer(null, ws).from, 'workspace')
  assert.equal(layer({ seq: 5, payload: { a: 2 } }, ws).from, 'workspace')
  assert.equal(layer({ seq: 11, payload: { a: 2 } }, ws).value.a, 2)
  assert.equal(layer({ seq: 3, payload: { a: 2 } }, null).from, 'chat')
})

test('limits: unknown and host-level keys are refused, values checked, managed only goes down', () => {
  const open = { managed: false }
  assert.deepEqual(normalizeLimits({ cpus: '4', memory: '8g', timeoutMs: 5000 }, open), {
    cpus: '4',
    memory: '8g',
    timeoutMs: 5000,
  })
  for (const bad of [
    { runArgs: ['--privileged'] },
    { envFile: '/etc/passwd' },
    { podman: 'x' },
    { workdir: '/' },
    { mountDir: '/' },
    { cpus: '-1' },
    { memory: '2 gigs' },
    { pids: 3 },
    { network: 'open' },
    { image: '--privileged x' },
    { env: { HTTPS_PROXY: 'http://x' } },
    { timeoutMs: 9000, maxTimeoutMs: 2000 },
  ]) {
    assert.throws(() => normalizeLimits(bad, open), Error, JSON.stringify(bad))
  }
  const managed = {
    managed: true,
    global: {
      memory: '2g',
      cpus: '2',
      pids: 512,
      timeoutMs: 60000,
      maxTimeoutMs: 600000,
      maxDirMB: 500,
    },
  }
  assert.deepEqual(normalizeLimits({ cpus: '1', memory: '1g' }, managed), {
    cpus: '1',
    memory: '1g',
  })
  assert.throws(() => normalizeLimits({ cpus: '4' }, managed), /operator/)
  assert.throws(() => normalizeLimits({ memory: '4g' }, managed), /operator/)
  assert.throws(() => normalizeLimits({ image: 'localhost/x' }, managed), /operator/)
  assert.throws(() => normalizeLimits({ network: 'auto' }, managed), /operator/)
  assert.equal(memBytes('512m'), 512 * 1024 * 1024)
})

test('store: atomic file with mode 0600, a bad file is kept aside', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-store-'))
  const s = createStore(dir)
  s.put('a', { title: 'A', sections: { 'sandbox-files': { rules: [] } } })
  assert.equal(fs.statSync(path.join(dir, 'workspaces.json')).mode & 0o777, 0o600)
  assert.deepEqual(createStore(dir).get('a')?.sections, { 'sandbox-files': { rules: [] } })
  assert.throws(() => s.put('Bad Id', { sections: {} }), /workspace id/)
  fs.writeFileSync(path.join(dir, 'workspaces.json'), '{nope')
  const warnings = []
  assert.deepEqual(createStore(dir, (m) => warnings.push(m)).list(), [])
  assert.ok(fs.existsSync(path.join(dir, 'workspaces.json.bad')) && warnings.length === 1)
})

test('workspace: sections are checked by their plugin; versions outside the range do not register', async () => {
  const root = hostFixture()
  const b = await bootWith(root)
  try {
    const list = (await b.api('GET', '/workspace/workspaces')).json
    assert.deepEqual(
      list.plugins
        .filter((p) => p.ok)
        .map((p) => p.plugin)
        .sort(),
      ['agent-loop', 'sandbox-files', 'sandbox-git', 'sandbox-podman'],
    )
    assert.equal(
      (await save(b, 'bad-root', { 'sandbox-podman': { mounts: [{ root: 'nope', path: 'x' }] } }))
        .status,
      400,
    )
    assert.equal(
      (await save(b, 'bad-key', { 'sandbox-podman': { limits: { runArgs: ['--privileged'] } } }))
        .status,
      400,
    )
    assert.equal(
      (await save(b, 'bad-rule', { 'sandbox-files': { rules: [{ path: 'a', access: 'wat' }] } }))
        .status,
      400,
    )
    assert.equal(
      (await save(b, 'bad-repo', { 'sandbox-git': { repos: [{ root: 'src', path: '../x' }] } }))
        .status,
      400,
    )
    assert.equal((await save(b, 'Bad Id', {})).status, 400)
    assert.equal(
      (await save(b, 'bad-agent', { 'agent-loop': { disabled: ['agent-loop'] } })).status,
      400,
    )
    const svc = b.kernel.services.get('workspace').impl
    const old = svc.register('sandbox-files', { version: '1.0.0', normalize: (v) => v })
    assert.equal(old.ok, false)
    assert.match(old.reason, /outside/)
    assert.equal(svc.register('mystery', { version: '1.0.0', normalize: (v) => v }).ok, false)
    // selecting a workspace that is not saved is refused
    const s = newSession(b)
    assert.equal((await post(b, s, 'workspace.select', { workspace: 'nope' })).status, 400)
  } finally {
    await b.close()
  }
})

test('workspace: mounts and limits apply to the chat, precedence, fork, edits restart the sandbox', async () => {
  const root = hostFixture()
  const b = await bootWith(root)
  try {
    const put = await save(b, 'lm', {
      'sandbox-podman': {
        mounts: [{ root: 'data', path: 'sandi' }],
        limits: { cpus: '4', memory: '1g', timeoutMs: 5000, maxTimeoutMs: 8000 },
      },
    })
    assert.equal(put.status, 200, put.text)
    const plain = newSession(b)
    const s = newSession(b)
    assert.equal((await post(b, s, 'workspace.select', { workspace: 'lm' })).status, 200)
    assert.match(await bash(b, s, 'cat /data/sandi/x.csv'), /a,b/)
    const first = runs(b, s)[0]
    assert.ok(first.some((a) => /^--volume=.*sandi:\/data\/sandi:ro$/.test(a)))
    assert.ok(first.includes('--cpus=4') && first.includes('--memory=1g'), first.join(' '))
    // the chat that never picked one keeps the global defaults
    await bash(b, plain, 'true')
    assert.ok(runs(b, plain)[0].includes('--cpus=2'))
    assert.ok(!runs(b, plain)[0].some((a) => a.includes('/data/sandi')))
    // the chat's context lists the workspace's folders
    assert.ok(
      (await b.kernel.collectContext(s, { tools: true })).some((c) => /\/data\/sandi/.test(c.text)),
    )
    // editing the workspace restarts the sandbox with the new limits at its next use
    await save(b, 'lm', {
      'sandbox-podman': { mounts: [{ root: 'data', path: 'sandi' }], limits: { cpus: '3' } },
    })
    await bash(b, s, 'true')
    assert.ok(runs(b, s).at(-1).includes('--cpus=3'))
    assert.equal(runs(b, s).length, 2)
    // the chat's own mounts, newer than the pick, replace the workspace's
    assert.equal(
      (await post(b, s, 'sandbox-podman.mounts', { mounts: [{ root: 'data', path: 'other' }] }))
        .status,
      200,
    )
    await bash(b, s, 'true')
    const own = runs(b, s).at(-1)
    assert.ok(
      own.some((a) => a.endsWith(':/data/other:ro')) && !own.some((a) => a.includes('/data/sandi')),
    )
    assert.equal(
      (await b.api('GET', `/sandbox-podman/sessions/${s}/mounts`)).json.workspace,
      undefined,
    )
    // picking the workspace again resets the chat to it
    await post(b, s, 'workspace.select', { workspace: 'lm' })
    await bash(b, s, 'true')
    assert.ok(
      runs(b, s)
        .at(-1)
        .some((a) => a.endsWith(':/data/sandi:ro')),
    )
    assert.equal((await b.api('GET', `/sandbox-podman/sessions/${s}/mounts`)).json.workspace, 'lm')
    // a fork follows its parent's pick
    const f = b.kernel.store.fork(s, b.kernel.store.open(s).lastSeq).id
    await bash(b, f, 'true')
    assert.ok(runs(b, f)[0].some((a) => a.endsWith(':/data/sandi:ro')))
    // a deleted workspace falls back to the global config
    assert.equal((await b.api('DELETE', '/workspace/workspaces/lm')).status, 200)
    await bash(b, s, 'true')
    assert.ok(runs(b, s).at(-1).includes('--cpus=2'))
    assert.ok(
      !runs(b, s)
        .at(-1)
        .some((a) => a.includes('/data/sandi')),
    )
  } finally {
    await b.close()
  }
})

test("workspace: a select that is not the user's own is ignored", async () => {
  const root = hostFixture()
  const b = await bootWith(root)
  try {
    await save(b, 'lm', { 'sandbox-podman': { limits: { cpus: '4' } } })
    const s = newSession(b)
    b.kernel.store.open(s).append('workspace.select', { workspace: 'lm' }, { actor: 'agent' })
    b.kernel.store
      .open(s)
      .append('workspace.select', { workspace: 'lm' }, { actor: 'user', origin: 'evil' })
    assert.equal(b.kernel.services.get('workspace').impl.resolve(s, 'sandbox-podman'), null)
    await bash(b, s, 'true')
    assert.ok(runs(b, s)[0].includes('--cpus=2'))
    // another plugin cannot write the kind at all
    assert.throws(
      () =>
        b.kernel
          .api('sandbox-git', {
            manifest: {
              id: 'sandbox-git',
              capabilities: { events: { append: ['workspace.select'] } },
            },
          })
          .log.append(s, 'workspace.select', {}),
      /written by workspace only/,
    )
  } finally {
    await b.close()
  }
})

test("workspace: file rules and plugin switches follow the chat's workspace", async () => {
  const root = hostFixture()
  const b = await bootWith(root)
  try {
    await save(b, 'strict', {
      'sandbox-files': { default: 'rw', rules: [{ path: 'locked/**', access: 'r' }] },
      'agent-loop': { disabled: ['sandbox-git'] },
    })
    const s = newSession(b)
    await post(b, s, 'workspace.select', { workspace: 'strict' })
    const ok = await run(b, s, 'fs_write', { path: 'free.txt', content: 'x' })
    assert.ok(ok.ok, ok.content)
    const no = await run(b, s, 'fs_write', { path: 'locked/a.txt', content: 'x' })
    assert.ok(!no.ok, 'writes under a read-only rule are refused')
    const plugins = (await b.api('GET', `/agent-loop/sessions/${s}/plugins`)).json
    assert.deepEqual(plugins.disabled, ['sandbox-git'])
    // the chat's own switches, newer than the pick, win
    await post(b, s, 'agent-loop.plugins', { disabled: [] })
    assert.deepEqual((await b.api('GET', `/agent-loop/sessions/${s}/plugins`)).json.disabled, [])
    // a snapshot recreates what the chat has now
    const snap = await b.api('POST', `/workspace/workspaces/copy/from-session/${s}`, {})
    assert.equal(snap.status, 200, snap.text)
    assert.deepEqual(snap.json.sections['agent-loop'].disabled, [])
  } finally {
    await b.close()
  }
})

test('workspace: picking one imports its git repos and says what happened', async () => {
  const root = hostFixture()
  const b = await bootWith(root)
  try {
    await save(b, 'code', {
      'sandbox-git': {
        repos: [
          { root: 'src', path: 'proj' },
          { root: 'src', path: 'missing' },
        ],
      },
    })
    const s = newSession(b)
    await post(b, s, 'workspace.select', { workspace: 'code' })
    const done = await until(() => events(b, s, 'sandbox-git.workspace')[0], 15000, 'import line')
    assert.deepEqual(done.payload.imported, ['proj'])
    assert.equal(done.payload.failed.length, 1)
    assert.match(await bash(b, s, 'cat proj/a.txt'), /v1/)
    const repo = events(b, s, 'sandbox-git.repo')[0]
    assert.equal(repo.payload.via, 'workspace:code')
    // picking again fetches instead of failing on the existing folder
    await post(b, s, 'workspace.select', { workspace: 'code' })
    await until(() => events(b, s, 'sandbox-git.workspace').length === 2, 15000, 'second pick')
    assert.deepEqual(events(b, s, 'sandbox-git.workspace')[1].payload.imported, ['proj'])
  } finally {
    await b.close()
  }
})

/** A free TCP port. */
async function freePort() {
  const server = net.createServer().listen(0, '127.0.0.1')
  await new Promise((r) => server.once('listening', r))
  const { port } = server.address()
  await new Promise((r) => server.close(r))
  return port
}

/** CONNECT through a proxy with an optional credential: resolves the status code. */
function connect(port, hostport, auth) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'CONNECT',
      path: hostport,
      headers: auth
        ? { 'Proxy-Authorization': 'Basic ' + Buffer.from(auth).toString('base64') }
        : {},
    })
    req.on('connect', (res, sock) => {
      sock.destroy()
      resolve({ status: res.statusCode, headers: res.headers })
    })
    req.on('response', (res) => resolve({ status: res.statusCode, headers: res.headers }))
    req.on('error', reject)
    req.end()
  })
}

test('workspace egress: a per-chat credential adds the workspace domains, 407 asks for it', async () => {
  const port = await freePort()
  const root = hostFixture()
  const b = await bootWith(
    root,
    ['workspace', 'sandbox-egress', 'sandbox-podman', 'code-exec', 'approvals'],
    {
      env: {
        SANDBOX_NETWORK: 'auto',
        SANDBOX_EGRESS_PORT: String(port),
        SANDBOX_EGRESS_PROXY_ADDR: '127.0.0.1',
        SANDBOX_NFT: path.join(REPO, 'tests/bin/nsenter'),
      },
    },
  )
  try {
    assert.equal(
      (await save(b, 'hf', { 'sandbox-egress': { allow: ['hf.example', '*.cdn.example'] } }))
        .status,
      200,
    )
    assert.equal((await save(b, 'bad', { 'sandbox-egress': { allow: ['10.0.0.1'] } })).status, 400)
    const s = newSession(b)
    const other = newSession(b)
    await post(b, s, 'workspace.select', { workspace: 'hf' })
    const env = await bash(b, s, 'env | grep -i https_proxy')
    const token = new RegExp(
      `https_proxy=http://s:([0-9a-f]{32})@127\\.0\\.0\\.1:${port}`,
      'i',
    ).exec(env)?.[1]
    assert.ok(token, env)
    const otherEnv = await bash(b, other, 'env | grep -i https_proxy')
    const otherToken = new RegExp('https_proxy=http://s:([0-9a-f]{32})@', 'i').exec(otherEnv)?.[1]
    assert.ok(otherToken && otherToken !== token, 'each chat has its own credential')
    const overlay = path.join(b.home, 'plugins/sandbox-egress/overlay.json')
    const hash = (t) => crypto.createHash('sha256').update(t).digest('hex')
    await until(() => JSON.parse(fs.readFileSync(overlay, 'utf8'))[hash(token)], 5000, 'overlay')
    const file = JSON.parse(fs.readFileSync(overlay, 'utf8'))
    assert.deepEqual(file[hash(token)], ['hf.example', '*.cdn.example'])
    assert.ok(!(hash(otherToken) in file), 'a chat without extra domains has no entry')
    assert.ok(!fs.readFileSync(overlay, 'utf8').includes(token), 'only hashes are stored')
    assert.equal(fs.statSync(overlay).mode & 0o777, 0o600)
    // the proxy: the chat's domain passes (resolution then fails, 502), others are refused
    const ok = await connect(port, 'hf.example:443', `s:${token}`)
    assert.ok(![403, 407].includes(ok.status), `allowed host got ${ok.status}`)
    assert.ok(![403, 407].includes((await connect(port, 'a.cdn.example:443', `s:${token}`)).status))
    assert.equal((await connect(port, 'hf.example:443', `s:${otherToken}`)).status, 403)
    assert.equal((await connect(port, 'hf.example:443', 's:wrong')).status, 403)
    assert.equal((await connect(port, 'nope.example:443', `s:${token}`)).status, 403)
    const ask = await connect(port, 'hf.example:443')
    assert.equal(ask.status, 407)
    assert.match(String(ask.headers['proxy-authenticate']), /Basic/)
    // the base list still works without any credential
    assert.ok(![403, 407].includes((await connect(port, 'pypi.org:443')).status))
    // another workspace (or none) takes the domains away for new connections
    await post(b, s, 'workspace.select', { workspace: null })
    await until(
      () => !(hash(token) in JSON.parse(fs.readFileSync(overlay, 'utf8'))),
      5000,
      'overlay cleared',
    )
    assert.equal((await connect(port, 'hf.example:443', `s:${token}`)).status, 403)
  } finally {
    await b.close()
  }
})
