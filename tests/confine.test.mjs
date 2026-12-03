/**
 * bwrap confinement of process plugins (kernel/confine.js): what a confined plugin can see, read,
 * write and connect to, how it is reported, fail-closed behaviour, refused mounts, and the blob
 * upload methods a confined plugin uses instead of writing into the data dir. Skipped when bwrap
 * does not work on this machine.
 *
 * Example:
 *   REPO=$PWD node --test tests/confine.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { boot, newSession, tmp, REPO } from './helpers.mjs'
import { bwrapCommand, commandRoots } from '../kernel/confine.js'
import { kernelMethods } from '../kernel/remote.js'
import { createHost } from '../kernel/host.js'
import http from 'node:http'
import { requestedMounts, covers } from '../kernel/confine.js'

let works = process.platform === 'linux'
try {
  execFileSync('bwrap', ['--ro-bind', '/', '/', '--unshare-all', 'true'], { stdio: 'ignore' })
  execFileSync('python3', ['--version'], { stdio: 'ignore' })
} catch {
  works = false
}
const t = { skip: !works && 'bwrap or python3 missing / not usable here' }

/** Run a probe tool of the fs-probe fixture and parse its JSON answer. */
async function probe(b, s, name, args) {
  const r = await b.kernel.tools.dispatch(s, { id: 'c' + Math.random(), name, args })
  assert.equal(r.ok, true, r.content)
  return JSON.parse(r.content)
}

test('bwrap command: system read-only, declared binds, own namespaces, net only on request', () => {
  const c = bwrapCommand({ cmd: 'python3', args: ['p.py'], cwd: '/', ro: ['/'], rw: ['/'] })
  assert.equal(c.cmd, 'bwrap')
  assert.ok(c.args.includes('--unshare-all'))
  assert.ok(!c.args.includes('--share-net'))
  assert.deepEqual(c.args.slice(-3), ['--', 'python3', 'p.py'])
  const n = bwrapCommand({ cmd: 'x', cwd: '/', net: true, bin: '/opt/bwrap' })
  assert.ok(n.args.includes('--share-net'))
  assert.equal(n.cmd, '/opt/bwrap')
  // interpreters under /usr need nothing extra; node from /opt/node22 needs its prefix
  assert.deepEqual(commandRoots('/usr/bin/env', '/'), [])
})

test('confined plugin: sees only its folders; no harness data, no network', t, async () => {
  const outside = tmp('outside-')
  fs.writeFileSync(path.join(outside, 'secret'), 'x')
  const b = await boot({
    plugins: ['fs-probe'],
    config: {
      plugins: { approvedMounts: { 'fs-probe': [{ path: 'examples/config', mode: 'ro' }] } },
    },
  })
  try {
    const entry = b.kernel.plugins.get('fs-probe')
    assert.equal(entry.status, 'loaded', entry.error)
    const s = newSession(b)
    const env = await probe(b, s, 'probe_env', {})
    const data = path.join(b.home, 'plugins', 'fs-probe')
    assert.equal(env.home, data, '$HOME is the data dir')

    // the harness data dir (sessions, blobs, env file) does not exist inside
    assert.equal(
      (await probe(b, s, 'probe_path', { path: path.join(b.home, 'sessions') })).exists,
      false,
    )
    assert.equal((await probe(b, s, 'probe_path', { path: b.kernel.blobs.dir })).exists, false)
    assert.equal(
      (await probe(b, s, 'probe_path', { path: path.join(outside, 'secret') })).exists,
      false,
    )
    if (process.env.HOME && process.env.HOME !== '/') {
      const h = await probe(b, s, 'probe_path', { path: path.join(process.env.HOME, '.ssh') })
      assert.equal(h.exists, false, 'no ~/.ssh')
    }
    // own data dir: read-write; own folder and declared fs.read: read-only
    const w = await probe(b, s, 'probe_path', { path: data, write: true })
    assert.deepEqual([w.read, w.write], [true, true])
    const own = await probe(b, s, 'probe_path', { path: entry.manifest.dir, write: true })
    assert.deepEqual([own.read, own.write], [true, false])
    const decl = await probe(b, s, 'probe_path', {
      path: path.join(REPO, 'examples/config'),
      write: true,
    })
    assert.deepEqual([decl.read, decl.write], [true, false])
    // no `net` capability: own network namespace, the kernel's port is unreachable
    const port = new URL(b.base).port
    assert.equal((await probe(b, s, 'probe_tcp', { host: '127.0.0.1', port })).ok, false)

    const { json } = await b.api('GET', '/hello')
    const c = json.plugins.find((p) => p.id === 'fs-probe').confinement
    assert.equal(c.mode, 'bwrap')
    assert.equal(c.net, false)
    assert.ok(c.rw.includes(data))
    assert.equal(json.plugins.find((p) => p.id === 'fs-probe').mode, 'process')
  } finally {
    await b.close()
    fs.rmSync(outside, { recursive: true, force: true })
  }
})

test('config mounts: folders named in the plugin config are mounted read-only', t, async () => {
  const extra = tmp('extra-')
  fs.writeFileSync(path.join(extra, 'paper.txt'), 'hello')
  const b = await boot({
    plugins: ['fs-probe'],
    config: {
      plugins: {
        config: { 'fs-probe': { extra: [extra] } },
        approvedMounts: { 'fs-probe': [{ path: extra, mode: 'ro' }] },
      },
    },
  })
  try {
    const s = newSession(b)
    const r = await probe(b, s, 'probe_path', { path: path.join(extra, 'paper.txt'), write: true })
    assert.deepEqual([r.exists, r.read, r.write], [true, true, false])
  } finally {
    await b.close()
    fs.rmSync(extra, { recursive: true, force: true })
  }
})

test('mounts that expose the harness data dir are refused', t, async () => {
  // "/" and the temp folder both contain the (temporary) harness data dir of the test kernel
  for (const bad of ['/', os.tmpdir()]) {
    const b = await boot({
      plugins: ['fs-probe'],
      config: {
        plugins: {
          config: { 'fs-probe': { extra: [bad] } },
          // as if the config file were edited by hand: the kernel still refuses
          approvedMounts: { 'fs-probe': [{ path: bad, mode: 'ro' }] },
        },
      },
    })
    try {
      const e = b.kernel.plugins.get('fs-probe')
      assert.equal(e.status, 'failed')
      assert.match(e.error, /refusing to mount ".*": it contains the harness data dir/)
    } finally {
      await b.close()
    }
  }
})

test('unconfined: mode "none" runs without bwrap and says why; "required" refuses', t, async () => {
  const b = await boot({
    plugins: ['fs-probe'],
    config: { plugins: { confine: { mode: 'none' } } },
  })
  try {
    const { json } = await b.api('GET', '/hello')
    const c = json.plugins.find((p) => p.id === 'fs-probe').confinement
    assert.deepEqual([c.mode, c.why], ['none', 'plugins.confine is "none"'])
    const s = newSession(b)
    assert.equal(
      (await probe(b, s, 'probe_path', { path: path.join(b.home, 'sessions') })).exists,
      true,
    )
  } finally {
    await b.close()
  }
  // fail closed: bwrap "missing" and the operator demands confinement
  const c = await boot({
    plugins: ['fs-probe', 'echo-py'],
    config: { plugins: { confine: { mode: 'bwrap', bwrap: '/nonexistent/bwrap' } } },
  })
  try {
    const e = c.kernel.plugins.get('fs-probe')
    assert.equal(e.status, 'failed')
    assert.match(e.error, /cannot confine/)
    assert.equal(c.kernel.plugins.get('echo-py').status, 'failed', 'every process plugin')
  } finally {
    await c.close()
  }
  // auto: bwrap missing -> unconfined with the reason
  const a = await boot({
    plugins: ['fs-probe'],
    config: { plugins: { confine: { bwrap: '/nonexistent/bwrap' } } },
  })
  try {
    const e = a.kernel.plugins.get('fs-probe')
    assert.equal(e.status, 'loaded')
    assert.equal(e.manifest.confinement.mode, 'none')
    assert.match(e.manifest.confinement.why, /not found/)
  } finally {
    await a.close()
  }
})

test('blobs: put and streamed upload from a confined plugin; capability enforced', t, async () => {
  const b = await boot({ plugins: ['fs-probe'] })
  try {
    const s = newSession(b)
    const one = await probe(b, s, 'probe_blob', { text: 'hello blobs' })
    const sha = crypto.createHash('sha256').update('hello blobs').digest('hex')
    assert.equal(one.blob, sha)
    assert.equal(b.kernel.blobs.getText(sha), 'hello blobs')
    const many = await probe(b, s, 'probe_blob', { text: 'hello blobs', chunked: true })
    assert.equal(many.blob, sha, 'streamed upload gives the same id')
    const big = await probe(b, s, 'probe_blob', { size: 300000, chunked: false })
    assert.equal(b.kernel.blobs.get(big.blob).length, 300000)
    assert.ok(
      !fs.readdirSync(b.kernel.blobs.dir).some((f) => f.startsWith('.upload-')),
      'no temp files',
    )
    const rep = (await b.api('GET', '/plugins/fs-probe/capabilities')).json
    assert.ok(rep.used.blobs)
    // a plugin that declares capabilities but not "blobs" is refused
    const m = kernelMethods({
      kernel: b.kernel,
      resolve: () => ({ id: 'x', k: {}, manifest: { id: 'x', capabilities: {} } }),
    })
    assert.throws(() => m['blobs.put']({ base64: 'aGk=' }), /capability "blobs" not declared by x/)
  } finally {
    await b.close()
  }
})

test('blobs: writer streams, enforces maxBytes, aborts cleanly', async () => {
  const b = await boot({ plugins: [] })
  try {
    const w = b.kernel.blobs.writer()
    w.write(Buffer.from('he'))
    w.write(Buffer.from('llo'))
    assert.equal(w.commit(), b.kernel.blobs.put('hello'))
    const small = b.kernel.blobs.writer({ maxBytes: 3 })
    assert.throws(() => small.write(Buffer.from('toolong')), /larger than 3/)
    assert.ok(!fs.readdirSync(b.kernel.blobs.dir).some((f) => f.startsWith('.upload-')))
  } finally {
    await b.close()
  }
})

test('approvals: covers sub-folders; rw covers ro; grants count as approved', () => {
  const a = [{ path: '/data', mode: 'ro' }]
  assert.equal(covers(a, '/data', 'ro'), true)
  assert.equal(covers(a, '/data/x', 'ro'), true)
  assert.equal(covers(a, '/database', 'ro'), false)
  assert.equal(covers(a, '/data', 'rw'), false)
  assert.equal(covers([{ path: '/data', mode: 'rw' }], '/data/x', 'ro'), true)
  const kernel = { root: '/r', home: '/r/harness-data', config: { plugins: {} } }
  const m = {
    id: 'x',
    capabilities: { fs: { read: ['corpus', 'shared'], write: ['out'] } },
    grants: { fs: { read: ['shared'] } },
    mounts: { ro: ['config:roots'], rw: ['config-dir:notes.file'] },
  }
  const r = requestedMounts(kernel, m, {
    config: { roots: ['/papers'], notes: { file: '/org/notes.org' } },
  })
  assert.deepEqual(
    r.map((x) => [x.path, x.mode, x.source, x.approved]),
    [
      ['/r/corpus', 'ro', 'manifest', false],
      ['/r/shared', 'ro', 'grant', true],
      ['/r/out', 'rw', 'manifest', false],
      ['/papers', 'ro', 'config', false],
      ['/org', 'rw', 'config', false],
    ],
  )
})

test(
  'approvals: unapproved folders are not mounted; approve and revoke through the API',
  t,
  async () => {
    const root = tmp('root-')
    const extra = tmp('extra-')
    fs.writeFileSync(path.join(extra, 'paper.txt'), 'hello')
    fs.writeFileSync(
      path.join(root, 'harness.config.json'),
      JSON.stringify({
        pluginDirs: [path.join(REPO, 'tests/fixtures/plugins')],
        plugins: {
          enabled: ['fs-probe'],
          trusted: [path.join(REPO, 'tests/fixtures/plugins')],
          config: { 'fs-probe': { extra: [extra] } },
        },
      }),
    )
    const saved = process.env.HARNESS_PLUGINS
    delete process.env.HARNESS_PLUGINS
    const host = await createHost({ root, home: path.join(root, 'harness-data') })
    const server = http.createServer((req, res) => host.handler(req, res, () => res.end()))
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const base = `http://127.0.0.1:${server.address().port}`
    /** Call the kernel API with the current token. */
    const api = async (method, p, body) => {
      const token = (await (await fetch(base + '/hello')).json()).token
      const r = await fetch(base + p, {
        method,
        headers: { 'content-type': 'application/json', 'x-harness-token': token },
        body: body ? JSON.stringify(body) : undefined,
      })
      return { status: r.status, json: await r.json() }
    }
    /** Can the plugin see the extra folder's file? */
    const sees = async () => {
      const k = host.kernel
      const r = await k.tools.dispatch(k.store.create({ title: 't' }).id, {
        id: 'c' + Math.random(),
        name: 'probe_path',
        args: { path: path.join(extra, 'paper.txt') },
      })
      return JSON.parse(r.content).exists
    }
    try {
      const card = (await api('GET', '/config')).json.plugins.find((p) => p.id === 'fs-probe')
      const req = card.mounts.find((x) => x.path === extra)
      assert.deepEqual([req.mode, req.source, req.approved], ['ro', 'config', false])
      assert.equal(await sees(), false, 'not mounted before approval')
      const pending = host.kernel.plugins.get('fs-probe').manifest.confinement.pending
      assert.ok(pending.some((x) => x.path === extra))

      // only what the plugin asks for, and no more than it asks for
      assert.equal(
        (await api('POST', '/config/mounts/fs-probe', { approve: [{ path: '/etc' }] })).status,
        400,
      )
      const rw = await api('POST', '/config/mounts/fs-probe', {
        approve: [{ path: extra, mode: 'rw' }],
      })
      assert.equal(rw.status, 400)
      const ok = await api('POST', '/config/mounts/fs-probe', { approve: [{ path: extra }] })
      assert.equal(ok.status, 200)
      assert.deepEqual(ok.json.approved, [{ path: extra, mode: 'ro' }])
      assert.equal(ok.json.restartNeeded, true)
      await api('POST', '/config/restart')
      assert.equal(await sees(), true, 'mounted after approval and restart')

      await api('POST', '/config/mounts/fs-probe', { revoke: 'all' })
      await api('POST', '/config/restart')
      assert.equal(await sees(), false, 'gone after revoking')
      assert.equal(
        JSON.parse(fs.readFileSync(path.join(root, 'harness.config.json'))).plugins
          .approvedMounts?.['fs-probe'],
        undefined,
      )
    } finally {
      await host.stop()
      await new Promise((r) => server.close(r))
      if (saved !== undefined) {
        process.env.HARNESS_PLUGINS = saved
      }
      fs.rmSync(root, { recursive: true, force: true })
      fs.rmSync(extra, { recursive: true, force: true })
    }
  },
)
