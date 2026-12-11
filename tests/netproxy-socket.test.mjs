/**
 * The egress proxy over a Unix socket (kernel/netproxy.ts, kernel/netshim.ts): a confined plugin
 * or host that declares `net` has its own network namespace and reaches the proxy only through a
 * socket bound into the sandbox; the host's network is not shared. Also the `"network": "host"`
 * manifest field. Skipped without a working bwrap.
 *
 * Example:
 *   REPO=$PWD node --test tests/netproxy-socket.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { boot, newSession, tmp } from './helpers.mjs'
import { bwrapCommand, netMode, pluginViolation } from '../kernel/confine.ts'
import { forward, run as shimRun } from '../kernel/netshim.ts'
import { startNetProxy } from '../kernel/netproxy.ts'
import { discover } from '../kernel/plugins.ts'

let works = process.platform === 'linux'
try {
  execFileSync('bwrap', ['--ro-bind', '/', '/', '--unshare-all', 'true'], { stdio: 'ignore' })
} catch {
  works = false
}
const t = { skip: !works && 'bwrap not usable here' }

/** A server answering "hello" on a free loopback port. */
async function hello() {
  const server = http.createServer((req, res) => res.end('hello'))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { server, port: server.address().port }
}

/** Dispatch a tool and return the result. */
const call = (b, s, name, args = {}) =>
  b.kernel.tools.dispatch(s, { id: 'c' + Math.random(), name, args })

test('bwrap command: proxy mode has no shared network, binds the socket, wraps in the forwarder', () => {
  const a = bwrapCommand({
    cmd: 'python3',
    args: ['p.py'],
    cwd: '/',
    proxy: { socket: '/tmp/x/p.sock', shim: { node: '/usr/bin/node', script: '/k/netshim.ts' } },
    bin: '/opt/bwrap',
  }).args
  assert.ok(!a.includes('--share-net'))
  assert.ok(a.includes('--unshare-all'))
  const bind = a.indexOf('/tmp/x/p.sock')
  assert.equal(a[bind - 1], '--bind')
  assert.equal(a[bind + 1], '/run/netproxy.sock')
  assert.ok(bind > a.indexOf('--tmpfs') + 1, 'bound after the private /run exists')
  assert.deepEqual(a.slice(a.indexOf('--') + 1), [
    '/usr/bin/node',
    '/k/netshim.ts',
    '/run/netproxy.sock',
    '3128',
    '--',
    'python3',
    'p.py',
  ])
  // a host starts the forwarder itself: its command is left alone
  const h = bwrapCommand({
    cmd: 'node',
    args: ['main.ts'],
    cwd: '/',
    proxy: { socket: '/tmp/x/p.sock' },
  })
  assert.deepEqual(h.args.slice(h.args.indexOf('--') + 1), ['node', 'main.ts'])
  assert.ok(!h.args.includes('--share-net'))
  // sharing the network stays possible, and is what `net: true` means
  assert.ok(bwrapCommand({ cmd: 'x', cwd: '/', net: true }).args.includes('--share-net'))
})

test('netMode: none without net, proxy when declared, host when asked for or without a proxy', () => {
  const k = { netproxy: { socket: '/s' } }
  const withNet = { id: 'a', capabilities: { net: ['example.com'] } }
  assert.equal(netMode(k, [{ id: 'a' }]), 'none')
  assert.equal(netMode(k, [withNet]), 'proxy')
  assert.equal(netMode(k, [{ id: 'a' }, withNet]), 'proxy', 'one member is enough')
  assert.equal(netMode(k, [{ ...withNet, network: 'host' }]), 'host')
  assert.equal(netMode(k, [{ id: 'a', network: 'host' }]), 'host', 'a listener needs no net list')
  assert.equal(netMode({ netproxy: null }, [withNet]), 'host', 'no proxy socket: as before')
})

test('"network": "host" needs the harness own plugin under confine.require strict', () => {
  const kernel = { root: '/h', config: { plugins: { confine: { require: 'strict' } } } }
  assert.match(
    pluginViolation(kernel, { id: 'x', dir: '/other/x', network: 'host' }),
    /needs the host network/,
  )
  assert.equal(
    pluginViolation(kernel, { id: 'egress', dir: '/h/plugins/egress', network: 'host' }),
    null,
  )
})

test('forwarder: loopback port to the socket, and the proxy answers on it', async () => {
  const { server, port: target } = await hello()
  const proxy = await startNetProxy({
    config: { capabilities: { netAllowPrivate: true } },
    logger: { scope: () => ({ debug() {}, warn() {} }) },
    plugins: { get: () => ({ manifest: { id: 'p', capabilities: { net: ['127.0.0.1'] } } }) },
    caps: { allows: () => true, gate() {} },
  })
  const shim = await forward(proxy.socket, 0)
  try {
    assert.equal(fs.statSync(proxy.socket).mode & 0o777, 0o600)
    const u = new URL(proxy.envFor('p', shim.address().port).HTTP_PROXY)
    const body = await new Promise((resolve, reject) => {
      http
        .get(
          {
            host: u.hostname,
            port: u.port,
            path: `http://127.0.0.1:${target}/`,
            headers: {
              'proxy-authorization':
                'Basic ' + Buffer.from(`${u.username}:${u.password}`).toString('base64'),
            },
          },
          (r) => {
            let s = ''
            r.on('data', (c) => (s += c))
            r.on('end', () => resolve(`${r.statusCode} ${s}`))
          },
        )
        .on('error', reject)
    })
    assert.equal(body, '200 hello')
    // no credentials: refused, also through the socket
    const bad = await new Promise((resolve, reject) => {
      const c = net.connect(proxy.socket, () =>
        c.write(`GET http://127.0.0.1:${target}/ HTTP/1.1\r\nHost: x\r\n\r\n`),
      )
      let s = ''
      c.on('data', (d) => (s += d))
      c.on('end', () => resolve(s))
      c.on('error', reject)
    })
    assert.match(bad, /^HTTP\/1.1 407/)
  } finally {
    shim.close()
    await proxy.close()
    server.close()
  }
  assert.ok(!fs.existsSync(proxy.socket), 'the socket is removed when the proxy closes')
})

test('forwarder command: runs the command, passes its status on', async () => {
  const sock = path.join(tmp('shim-'), 's.sock')
  const s = net.createServer().listen(sock)
  try {
    assert.equal(await shimRun([sock, '0', '--', 'sh', '-c', 'exit 7']), 7)
    await assert.rejects(shimRun([sock, '0', 'sh']), /usage/)
    assert.equal(await shimRun([sock, '0', '--', '/nonexistent/x']), 127)
  } finally {
    s.close()
  }
})

test(
  'process plugin: own network namespace, the proxy works, going around it does not',
  t,
  async () => {
    const { server, port } = await hello()
    const b = await boot({
      plugins: ['net-py'],
      config: { capabilities: { netAllowPrivate: true } },
    })
    try {
      const m = b.kernel.plugins.get('net-py')
      assert.equal(m.status, 'loaded', m.error)
      assert.equal(m.manifest.confinement.network, 'proxy')
      assert.equal(m.manifest.confinement.net, false)
      const s = newSession(b)
      const url = `http://127.0.0.1:${port}/`
      assert.equal((await call(b, s, 'net_get', { url })).content, '200 hello')
      const direct = await call(b, s, 'net_direct', { url })
      assert.match(
        direct.content,
        /failed/,
        'no route around the proxy: the host loopback is not there',
      )
      // the proxy still decides: a host the plugin did not declare is refused
      assert.match(
        (await call(b, s, 'net_get', { url: `http://localhost:${port}/` })).content,
        /403/,
      )
    } finally {
      await b.close()
      server.close()
    }
  },
)

test('plugin host: fetch goes through the proxy, a raw connect finds nothing', t, async () => {
  const { server, port } = await hello()
  const b = await boot({
    plugins: ['host-net'],
    config: {
      capabilities: { netAllowPrivate: true },
      plugins: { runtime: { 'host-net': 'host:hn' } },
    },
  })
  try {
    const e = b.kernel.plugins.get('host-net')
    assert.equal(e.status, 'loaded', e.error)
    const s = newSession(b)
    const f = JSON.parse(
      (await call(b, s, 'hnet_fetch', { url: `http://127.0.0.1:${port}/` })).content,
    )
    assert.deepEqual(f, { ok: true, status: 200, body: 'hello' })
    const raw = JSON.parse((await call(b, s, 'hnet_tcp', { port })).content)
    assert.equal(raw.ok, false, 'the host loopback is not shared')
    const denied = JSON.parse(
      (await call(b, s, 'hnet_fetch', { url: `http://localhost:${port}/` })).content,
    )
    assert.equal(denied.ok, false, 'an undeclared host is refused by the proxy')
  } finally {
    await b.close()
    server.close()
  }
})

test('manifest: "network" is "host" or absent', () => {
  const dir = path.join(tmp('net-manifest-'), 'odd')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'plugin.json'),
    JSON.stringify({ id: 'odd', version: '1.0.0', network: 'open' }),
  )
  const found = discover([path.dirname(dir)])
  assert.match(
    [...found.values()].find((m) => m.id === 'odd')?.error || '',
    /"network" must be "host"/,
  )
  fs.writeFileSync(
    path.join(dir, 'plugin.json'),
    JSON.stringify({ id: 'odd', version: '1.0.0', network: 'host' }),
  )
  assert.equal(
    [...discover([path.dirname(dir)]).values()].find((m) => m.id === 'odd')?.error,
    undefined,
  )
})
