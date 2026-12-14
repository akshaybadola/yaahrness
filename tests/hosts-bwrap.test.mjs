/**
 * Plugin hosts under bwrap (kernel/hosts.ts, kernel/confine.ts): a host sees only its members'
 * folders, has no network unless a member declares `net`, cannot create user namespaces, and its
 * child processes (capabilities.exec) stay inside the sandbox. The kernel's `k` calls still work
 * over the IPC channel. Skipped when bwrap does not work on this machine.
 *
 * Example:
 *   REPO=$PWD node --test tests/hosts-bwrap.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { boot, newSession, tmp } from './helpers.mjs'

let works = process.platform === 'linux'
try {
  execFileSync('bwrap', ['--ro-bind', '/', '/', '--unshare-all', 'true'], { stdio: 'ignore' })
} catch {
  works = false
}
const t = { skip: !works && 'bwrap not usable here' }

/** Run a host-probe tool and parse its JSON answer. */
async function probe(b, s, name, args = {}) {
  const r = await b.kernel.tools.dispatch(s, { id: 'c' + Math.random(), name, args })
  assert.equal(r.ok, true, r.content)
  return JSON.parse(r.content)
}

/** Boot with one fixture plugin in its own host. */
const start = (id, config = {}) =>
  boot({
    plugins: [id],
    config: { plugins: { runtime: { [id]: `host:${id}` }, ...config } },
  })

test('host under bwrap: own folders only, no network, no nested user namespaces', t, async () => {
  const outside = tmp('outside-')
  fs.writeFileSync(path.join(outside, 'secret'), 'x')
  const b = await start('host-probe')
  try {
    const e = b.kernel.plugins.get('host-probe')
    assert.equal(e.status, 'loaded', e.error)
    const s = newSession(b)
    const data = path.join(b.home, 'plugins', 'host-probe')
    const env = await probe(b, s, 'hprobe_env')
    assert.equal(env.home, data, '$HOME is the plugin data dir')
    assert.equal(env.host, 'plugin')
    assert.ok(env.pid <= 2, `own pid namespace (bwrap is the init), got ${env.pid}`)
    for (const p of [
      path.join(b.home, 'sessions'),
      b.kernel.blobs.dir,
      path.join(outside, 'secret'),
    ]) {
      assert.equal((await probe(b, s, 'hprobe_path', { path: p })).exists, false, p)
    }
    if (process.env.HOME && process.env.HOME !== '/') {
      const h = await probe(b, s, 'hprobe_path', { path: path.join(process.env.HOME, '.ssh') })
      assert.equal(h.exists, false, 'no ~/.ssh')
    }
    assert.equal((await probe(b, s, 'hprobe_path', { path: data })).read, true)
    const port = new URL(b.base).port
    assert.equal((await probe(b, s, 'hprobe_tcp', { host: '127.0.0.1', port })).ok, false)

    const { json } = await b.api('GET', '/hello')
    const c = json.plugins.find((p) => p.id === 'host-probe').confinement
    assert.equal(c.mode, 'bwrap')
    assert.equal(c.permissions, 'node')
    assert.equal(c.net, false)
    assert.ok(c.rw.includes(data))
  } finally {
    await b.close()
    fs.rmSync(outside, { recursive: true, force: true })
  }
})

test('host with exec: its child processes are inside the sandbox too', t, async () => {
  const b = await start('host-probe-exec')
  try {
    const e = b.kernel.plugins.get('host-probe-exec')
    assert.equal(e.status, 'loaded', e.error)
    const s = newSession(b)
    const run = (cmd) => probe(b, s, 'hprobe_sh', { cmd })
    const home = process.env.HOME && process.env.HOME !== '/' ? process.env.HOME : '/root'
    const hidden = [`${home}/.ssh`, `${b.home}/sessions`, '/etc/shadow', '/etc/ssh', '/etc/sudoers']
    const seen = await run(hidden.map((p) => `[ -e ${p} ] && echo SEES ${p}`).join('; ') + '; true')
    assert.equal(seen.out.trim(), '', 'a child sees none of the host files')
    assert.equal(
      (await run('[ -d /etc/ssl ] || [ -d /etc/pki ] || [ -d /etc/ca-certificates ]')).status,
      0,
    )
    const ns = await run(
      'if command -v unshare >/dev/null; then unshare -U true 2>/dev/null && echo OPEN || echo REFUSED; else echo REFUSED; fi',
    )
    assert.equal(ns.out.trim(), 'REFUSED', 'no nested user namespace from a child')
    const js =
      `require('net').connect(${new URL(b.base).port},'127.0.0.1')` +
      `.on('connect',()=>{console.log('CONNECTED');process.exit()})` +
      `.on('error',()=>{console.log('BLOCKED');process.exit()})`
    const net = await run(`${process.execPath} -e "${js}"`)
    assert.equal(net.out.trim(), 'BLOCKED', net.err)
  } finally {
    await b.close()
  }
})

test('host without exec: no child processes (Node permission model underneath)', t, async () => {
  const b = await start('host-probe')
  try {
    const r = await probe(b, newSession(b), 'hprobe_sh', { cmd: 'true' })
    assert.ok(r.refused || r.error || r.status !== 0, JSON.stringify(r))
  } finally {
    await b.close()
  }
})

test('host: plugins.confine.mode "none" runs without bwrap and says why', async () => {
  const b = await start('host-probe', { confine: { mode: 'none' } })
  try {
    const e = b.kernel.plugins.get('host-probe')
    assert.equal(e.status, 'loaded', e.error)
    const { json } = await b.api('GET', '/hello')
    const c = json.plugins.find((p) => p.id === 'host-probe').confinement
    assert.equal(c.mode, 'node-permission')
    assert.match(c.why, /none/)
  } finally {
    await b.close()
  }
})

test('host: confine.require refuses an unconfined host (bwrap that does not work)', t, async () => {
  const home = tmp('nobwrap-')
  const broken = path.join(home, 'bwrap')
  fs.writeFileSync(broken, '#!/bin/sh\necho "bwrap: broken" >&2\nexit 1\n', { mode: 0o755 })
  const b = await start('host-probe', { confine: { bwrap: broken, require: 'process' } })
  try {
    const e = b.kernel.plugins.get('host-probe')
    assert.equal(e.status, 'failed', 'the host does not start unconfined')
    assert.match(e.error, /cannot confine/)
  } finally {
    await b.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('host: a group shares one host; any member asking for bwrap decides', t, async () => {
  const b = await boot({
    plugins: ['host-demo', 'host-probe-exec'],
    config: {
      plugins: {
        runtime: { 'host-demo': 'host:both', 'host-probe-exec': 'host:both' },
        confine: { mode: 'none', plugins: { 'host-probe-exec': 'bwrap' } },
      },
    },
  })
  try {
    for (const id of ['host-demo', 'host-probe-exec']) {
      assert.equal(b.kernel.plugins.get(id).status, 'loaded', b.kernel.plugins.get(id).error)
    }
    assert.equal(b.kernel.hosts.groups.size, 1, 'one process for the group')
    assert.equal(b.kernel.hosts.confinementOf('both').mode, 'bwrap')
  } finally {
    await b.close()
  }
})
