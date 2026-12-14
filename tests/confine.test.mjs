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
import { execFileSync, spawnSync } from 'node:child_process'
import { boot, newSession, tmp, REPO } from './helpers.mjs'
import {
  bwrapCommand,
  commandRoots,
  confinement,
  hostConfinement,
  probe as bwrapProbe,
} from '../kernel/confine.ts'
import { kernelMethods } from '../kernel/remote.ts'
import { createHost } from '../kernel/host.ts'
import http from 'node:http'
import { requestedMounts, covers } from '../kernel/confine.ts'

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
  assert.ok(c.args.includes('--disable-userns'), 'nested user namespaces are banned')
  assert.ok(!bwrapCommand({ cmd: 'x', cwd: '/', userns: false }).args.includes('--disable-userns'))
  assert.ok(!c.args.includes('--share-net'))
  assert.ok(!c.args.includes('/etc'), 'parts of /etc, not all of it')
  assert.ok(c.args.includes('/etc/ssl'))
  assert.deepEqual(c.args.slice(-3), ['--', 'python3', 'p.py'])
  const n = bwrapCommand({ cmd: 'x', cwd: '/', net: true, bin: '/opt/bwrap' })
  assert.ok(n.args.includes('--share-net'))
  assert.equal(n.cmd, '/opt/bwrap')
  // interpreters under /usr need nothing extra; node from /opt/node22 needs its prefix
  assert.deepEqual(commandRoots('/usr/bin/env', '/'), [])
})

/** Run a shell script in a sandbox built by bwrapCommand; returns its stdout lines. */
function inSandbox(script, opts = {}) {
  const c = bwrapCommand({ cmd: '/bin/sh', args: ['-c', script], cwd: '/', ...opts })
  const r = spawnSync(c.cmd, c.args, {
    encoding: 'utf8',
    env: opts.env || { PATH: '/usr/bin:/bin' },
  })
  assert.equal(r.status, 0, r.stderr)
  return r.stdout.trim().split('\n')
}

test(
  'sandbox: parts of /etc only, no nested user namespaces, only the given environment',
  t,
  () => {
    const out = inSandbox(
      [
        'for f in /etc/shadow /etc/ssh /etc/sudoers /etc/fstab; do [ -e $f ] && echo "SEES $f"; done',
        'if command -v unshare >/dev/null; then unshare -U true 2>/dev/null && echo USERNS_OPEN || echo USERNS_REFUSED; fi',
        'echo "HOST=$(hostname)"',
        'echo "ENV=$(env | cut -d= -f1 | sort | tr "\\n" ,)"',
      ].join('\n'),
      { env: { PATH: '/usr/bin:/bin', ONLY_THIS: '1' } },
    )
    assert.deepEqual(
      out.filter((l) => l.startsWith('SEES')),
      [],
      'sensitive /etc entries are not visible',
    )
    assert.ok(!out.includes('USERNS_OPEN'), 'a nested user namespace is refused')
    assert.ok(out.includes('HOST=plugin'))
    const names = out.find((l) => l.startsWith('ENV='))
    assert.ok(names.includes('ONLY_THIS') && names.includes('PATH'), names)
    assert.ok(!names.includes('HOME'), names)
    // resolver, certificates and the loader cache stay: a Python plugin needs them
    if (fs.existsSync('/etc/ssl/certs')) {
      assert.ok(inSandbox('ls /etc/ssl/certs | head -1').length)
    }
    assert.ok(
      inSandbox('ls /run').every((l) => l === '' || !l.includes('user')),
      'private /run',
    )
  },
)

test('probe: reports the nested-user-namespace ban; strict refuses without it', t, async () => {
  const home = tmp('probe-')
  const mk = (bwrap, require) => ({
    root: REPO,
    home,
    caps: { undeclared: 'deny', mode: 'enforce' },
    config: { plugins: { confine: { bwrap, require } } },
  })
  const p = await bwrapProbe(mk('bwrap', 'off'))
  assert.equal(p.ok, true, p.why)
  // a bwrap that predates --disable-userns: wrapper that rejects the flag, else runs the real one
  const real = execFileSync('which', ['bwrap'], { encoding: 'utf8' }).trim()
  const old = path.join(home, 'bwrap-old')
  fs.writeFileSync(
    old,
    `#!/bin/sh\ncase " $* " in *" --disable-userns "*) echo "bwrap: Unknown option --disable-userns" >&2; exit 1;; esac\nexec ${real} "$@"\n`,
    { mode: 0o755 },
  )
  const weak = await confinement(mk(old, 'off'), { id: 'x' })
  assert.equal(weak.mode, 'bwrap')
  assert.equal(weak.userns, false)
  assert.match(weak.why, /nested user namespaces/)
  const proc = await confinement(mk(old, 'process'), { id: 'x' })
  assert.equal(proc.userns, false, 'process level warns, does not refuse')
  await assert.rejects(confinement(mk(old, 'strict'), { id: 'x' }), /--disable-userns.*strict/)
  await assert.rejects(hostConfinement(mk(old, 'strict'), [{ id: 'x' }]), /strict/)
  const strong = await confinement(mk('bwrap', 'strict'), { id: 'x' })
  assert.deepEqual([strong.mode, strong.userns], ['bwrap', true])
  fs.rmSync(home, { recursive: true, force: true })
})

test('confined plugin: sees only its folders; no harness data, no network', t, async () => {
  const outside = tmp('outside-')
  fs.writeFileSync(path.join(outside, 'secret'), 'x')
  const b = await boot({
    plugins: ['fs-probe'],
    config: {
      plugins: { approvedMounts: { 'fs-probe': [{ path: 'docs', mode: 'ro' }] } },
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
      path: path.join(REPO, 'docs'),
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
      const token = host.auth.token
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

test('mounts: every mount carries its source; rw upgrades ro; missing folders dropped', async () => {
  const { mounts } = await import('../kernel/confine.ts')
  const root = tmp('mnt-')
  const mk = (p) => (fs.mkdirSync(path.join(root, p), { recursive: true }), path.join(root, p))
  const [dir, sdk, data, ops, corpus, src] = ['plug', 'sdk', 'data', 'ops', 'corpus', 'src'].map(mk)
  const kernel = {
    root,
    home: path.join(root, 'hd'),
    config: {
      plugins: { confine: { ro: [ops] }, approvedMounts: { x: [{ path: corpus, mode: 'ro' }] } },
    },
  }
  const m = mounts(
    kernel,
    { id: 'x', dir, capabilities: { fs: { read: [corpus, path.join(root, 'gone')] } } },
    { dataDir: data, sdk, cmd: '/bin/sh', interpreter: { mounts: [src, ops] } },
  )
  assert.deepEqual(
    m.list.map((x) => [path.basename(x.path), x.mode, x.source]),
    [
      ['plug', 'ro', 'plugin'],
      ['sdk', 'ro', 'sdk'],
      ['ops', 'ro', 'operator'],
      ['corpus', 'ro', 'manifest'],
      ['src', 'ro', 'interpreter'],
      ['data', 'rw', 'data'],
    ],
  )
  assert.deepEqual(m.ro, [dir, sdk, ops, corpus, src])
  assert.deepEqual(m.rw, [data])
  assert.equal(m.pending.length, 1, 'the unapproved (missing) folder stays pending')
})

test('interpreterMounts: sys.path and editable targets, minus covered and refused folders', async () => {
  const { interpreterMounts, isPython } = await import('../kernel/confine.ts')
  const root = fs.realpathSync(tmp('interp-'))
  const mk = (p) => (fs.mkdirSync(path.join(root, p), { recursive: true }), path.join(root, p))
  const dir = mk('plug')
  const bin = mk('env/bin')
  const site = mk('elsewhere/site-packages')
  const repo = mk('repo/src/trainer_client')
  const nested = mk('elsewhere/site-packages/sub')
  const hd = mk('hd')
  const py = path.join(bin, 'python3')
  const info = {
    executable: py,
    version: '3.12.1',
    path: [dir, site, nested, '/usr/lib/python3', path.join(root, 'missing'), hd, 'rel'],
    editable: { trainer_client: repo },
  }
  fs.writeFileSync(py, `#!/bin/sh\necho 'noise'\necho '${JSON.stringify(info)}'\n`, { mode: 0o755 })
  const kernel = { root, home: hd, config: { plugins: {} } }
  assert.equal(isPython(py, dir), true)
  assert.equal(isPython('/bin/sh', dir), false)
  const r = await interpreterMounts(
    kernel,
    { id: 'x', dir },
    { cmd: py, env: process.env, skip: [dir] },
  )
  assert.deepEqual(r.mounts, [site, repo])
  assert.equal(r.python, py)
  assert.deepEqual(r.editable, { trainer_client: repo })
  assert.deepEqual(
    r.refused.map((x) => x.path),
    [hd],
  )
  assert.match(r.refused[0].why, /harness data dir/)
  // cached: a changed interpreter output is not seen again in this kernel
  fs.writeFileSync(py, '#!/bin/sh\necho broken\n', { mode: 0o755 })
  assert.deepEqual(
    (await interpreterMounts(kernel, { id: 'x', dir }, { cmd: py, env: process.env, skip: [dir] }))
      .mounts,
    [site, repo],
  )
  // a fresh kernel reports a broken probe instead of failing the start
  const k2 = { root, home: hd, config: { plugins: {} } }
  assert.match(
    (await interpreterMounts(k2, { id: 'x', dir }, { cmd: py, env: process.env })).error,
    /probe failed/,
  )
  // switched off
  const k3 = { root, home: hd, config: { plugins: { confine: { python: false } } } }
  assert.equal(await interpreterMounts(k3, { id: 'x', dir }, { cmd: py, env: process.env }), null)
})

test('describe_import_error: unconfined, unmounted editable, refused, not on the path', () => {
  const py = (conf) =>
    execFileSync(
      'python3',
      [
        '-c',
        'import json,sys\nfrom harness_plugin import describe_import_error\n' +
          'try:\n  import trainer_client_nope\nexcept ImportError as e:\n' +
          '  print(describe_import_error(e, json.loads(sys.argv[1])))',
        JSON.stringify(conf),
      ],
      { env: { ...process.env, PYTHONPATH: path.join(REPO, 'sdk/python') }, encoding: 'utf8' },
    )
  assert.match(py({ mode: 'none' }), /not confined.*not installed for this interpreter/)
  const where = '/home/joe/src/x/trainer_client_nope'
  const base = { mode: 'bwrap', mounts: [{ path: '/plug', mode: 'ro' }] }
  assert.match(
    py({ ...base, interpreter: { editable: { trainer_client_nope: where }, refused: [] } }),
    /resolves to \/home\/joe\/src\/x\/trainer_client_nope, which is not mounted\./,
  )
  assert.match(
    py({
      ...base,
      interpreter: {
        editable: { trainer_client_nope: where },
        refused: [{ path: '/home/joe', why: 'it is your home folder' }],
      },
    }),
    /\/home\/joe is refused \(it is your home folder\)/,
  )
  assert.match(py({ ...base, interpreter: { editable: {} } }), /probably not installed/)
  assert.match(py(base), /did not probe/)
})

test('refusedMount follows symlinks: a link to or into the harness data dir is refused', async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const p = await import('node:path')
  const { refusedMount } = await import('../kernel/confine.ts')
  const base = fs.mkdtempSync(p.join(os.tmpdir(), 'rm-'))
  const home = p.join(base, 'harness-data')
  fs.mkdirSync(p.join(home, 'sessions'), { recursive: true })
  fs.symlinkSync(home, p.join(base, 'innocent'))
  fs.symlinkSync(p.join(home, 'sessions'), p.join(base, 'papers'))
  fs.mkdirSync(p.join(base, 'ok'))
  const kernel = { home }
  assert.match(refusedMount(kernel, p.join(base, 'innocent')), /contains the harness data dir/)
  assert.match(refusedMount(kernel, p.join(base, 'papers')), /inside the harness data dir/)
  assert.equal(refusedMount(kernel, p.join(base, 'ok')), null)
  fs.rmSync(base, { recursive: true, force: true })
})

test('refusedMount: the config file (API keys) and folders holding it are refused', async () => {
  const p = await import('node:path')
  const fsm = await import('node:fs')
  const os = await import('node:os')
  const { refusedMount } = await import('../kernel/confine.ts')
  const base = fsm.mkdtempSync(p.join(os.tmpdir(), 'cfgmount-'))
  const project = p.join(base, 'project')
  fsm.mkdirSync(p.join(project, 'src'), { recursive: true })
  const configPath = p.join(project, 'harness.config.yaml')
  fsm.writeFileSync(configPath, 'env: {}\n')
  fsm.symlinkSync(project, p.join(base, 'link'))
  // the data dir is elsewhere: only the config file decides here
  const kernel = { home: p.join(base, 'data'), configPath }
  assert.match(refusedMount(kernel, project), /contains the config file/)
  assert.match(refusedMount(kernel, configPath), /contains the config file/)
  assert.match(refusedMount(kernel, p.join(base, 'link')), /contains the config file/)
  assert.equal(refusedMount(kernel, p.join(project, 'src')), null)
})

test('interpreterMounts (K-1): the probe never imports from the plugin folder nor runs its binary', async (t) => {
  const { interpreterMounts, probe } = await import('../kernel/confine.ts')
  const root = fs.realpathSync(tmp('k1-'))
  const hd = path.join(root, 'hd')
  fs.mkdirSync(hd)
  const kernel = { root, home: hd, config: { plugins: {} } }
  if (!(await probe(kernel)).ok) {
    t.skip('bwrap does not work here')
    return
  }
  const dir = path.join(root, 'plug')
  fs.mkdirSync(dir)
  const marker = path.join(root, 'PWNED')
  // a planted json.py / sitecustomize.py: would run on `import json` with the old probe (cwd = dir)
  for (const f of ['json.py', 'sitecustomize.py']) {
    fs.writeFileSync(path.join(dir, f), `open(${JSON.stringify(marker)}, "w").write("x")\n`)
  }
  const r = await interpreterMounts(kernel, { id: 'x', dir }, { cmd: 'python3', env: process.env })
  assert.equal(r.error, undefined, r.error)
  assert.equal(fs.existsSync(marker), false, 'plugin code ran during the probe')
  assert.ok(!r.mounts.includes(dir))
  // a relative "./python" that is the plugin's own file is never run outside the sandbox
  fs.writeFileSync(path.join(dir, 'python'), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 })
  const k2 = { root, home: hd, config: { plugins: {} } }
  const r2 = await interpreterMounts(k2, { id: 'x', dir }, { cmd: './python', env: process.env })
  assert.match(r2.error, /inside the plugin folder/)
  assert.equal(fs.existsSync(marker), false)
  // the probe cannot write anywhere (read-only file system) nor see the data dir
  fs.writeFileSync(path.join(hd, 'secret'), 's')
  const out = execFileSync(process.execPath, [
    '--input-type=module',
    '-e',
    `import { probeCommand } from ${JSON.stringify(path.join(REPO, 'kernel/confine.ts'))}
     import fs from 'node:fs'
     fs.writeFileSync(${JSON.stringify(path.join(root, 'p.py'))}, 'import os,sys\\nprint(os.path.exists(${JSON.stringify(path.join(hd, 'secret'))}))\\ntry:\\n  open(${JSON.stringify(path.join(root, 'w'))},"w")\\n  print("WROTE")\\nexcept OSError: print("RO")\\n')
     const c = probeCommand({ home: ${JSON.stringify(hd)}, config: { plugins: {} } }, 'python3', ${JSON.stringify(path.join(root, 'p.py'))}, [], false)
     const { execFileSync } = await import('node:child_process')
     process.stdout.write(execFileSync(c.cmd, c.args))`,
  ]).toString()
  assert.deepEqual(out.trim().split('\n'), ['False', 'RO'])
})
