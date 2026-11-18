/**
 * Unit tests for the egress filter and the in-process proxy (no containers involved).
 *
 * The proxy listens on a unix socket exactly like in production; tests talk to it with
 * http.request({ socketPath }) and the python forwarder is tested by bridging a TCP port to it.
 *
 * Example:
 *   REPO=$PWD node --test tests/egress.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { connectAny, isPrivateIp, matches, parseAllow } from '../plugins/sandbox-egress/filter.js'
import { createEgressProxy } from '../plugins/sandbox-egress/proxy.js'

const REPO = process.env.REPO || process.cwd()

test('filter: private ranges', () => {
  const privateIps = [
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '::1',
    'fe80::1',
    'fd00::1',
    '::ffff:10.0.0.1',
    '0.0.0.0',
  ]
  for (const ip of privateIps) {
    assert.ok(isPrivateIp(ip), ip)
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '151.101.1.1', '2606:4700::1111']) {
    assert.ok(!isPrivateIp(ip), ip)
  }
})

test('filter: allowlist matching', () => {
  const allow = parseAllow('# comment\nexample.com\n*.pypi.org\n\n')
  assert.ok(matches(allow, 'example.com'))
  assert.ok(!matches(allow, 'www.example.com'))
  assert.ok(!matches(allow, 'evilexample.com'))
  assert.ok(matches(allow, 'files.pypi.org'))
  assert.ok(!matches(allow, 'pypi.org'))
  assert.ok(matches(allow, 'EXAMPLE.com'))
})

/** Start a tiny HTTP server that answers every request with a fixed body. */
async function startTarget() {
  const server = http.createServer((req, res) => res.end('hello-from-target'))
  server.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  return server
}

/**
 * Start an egress proxy on a temp unix socket.
 *
 * @param {string[]} allowed  hosts on the allowlist
 * @param {number[]} ports  destination ports the proxy may use
 * @param {boolean} allowPrivate  permit loopback targets (tests only)
 */
async function startProxy(allowed, ports, allowPrivate = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'egress-'))
  const socketPath = path.join(dir, 'e.sock')
  const decisions = []
  const server = createEgressProxy({
    session: 's1',
    isAllowed: (host) => allowed.includes(host),
    onDecision: (decision) => decisions.push(decision),
    ports,
    allowPrivate,
  })
  server.listen(socketPath)
  await new Promise((resolve) => server.once('listening', resolve))
  return { server, socketPath, decisions, dir }
}

/** GET an absolute URL through the proxy socket. */
function getViaProxy(socketPath, url) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { socketPath, method: 'GET', path: url, headers: { host: new URL(url).host } },
      (res) => {
        let body = ''
        res.on('data', (chunk) => (body += chunk))
        res.on('end', () => resolve({ status: res.statusCode, body }))
      },
    )
    req.on('error', reject)
    req.end()
  })
}

/** CONNECT through the proxy socket. Resolves {status, sock?}. */
function connectViaProxy(socketPath, hostport) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, method: 'CONNECT', path: hostport })
    req.on('connect', (res, sock) => resolve({ status: res.statusCode, sock }))
    req.on('response', (res) => resolve({ status: res.statusCode }))
    req.on('error', reject)
    req.end()
  })
}

test('proxy: allowlist, IP literals, ports, CONNECT, decisions', async () => {
  const target = await startTarget()
  const port = target.address().port
  const p = await startProxy(['localhost'], [80, 443, port])
  try {
    const ok = await getViaProxy(p.socketPath, `http://localhost:${port}/`)
    assert.equal(ok.status, 200)
    assert.equal(ok.body, 'hello-from-target')

    const denied = await getViaProxy(p.socketPath, `http://example.org:${port}/`)
    assert.equal(denied.status, 403)

    const ip = await getViaProxy(p.socketPath, `http://127.0.0.1:${port}/`)
    assert.equal(ip.status, 403, 'IP literal refused even though listening')

    const badPort = await getViaProxy(p.socketPath, 'http://localhost:22/')
    assert.equal(badPort.status, 403, 'port not allowed')

    const tunnel = await connectViaProxy(p.socketPath, `localhost:${port}`)
    assert.equal(tunnel.status, 200)
    const reply = await new Promise((resolve) => {
      let body = ''
      tunnel.sock.on('data', (chunk) => {
        body += chunk
        if (body.includes('hello-from-target')) {
          resolve(body)
        }
      })
      tunnel.sock.write('GET / HTTP/1.0\r\nhost: localhost\r\n\r\n')
    })
    assert.match(reply, /hello-from-target/)
    tunnel.sock.destroy()

    assert.equal((await connectViaProxy(p.socketPath, 'example.org:443')).status, 403)

    assert.ok(p.decisions.some((d) => d.verdict === 'allow' && d.host === 'localhost'))
    assert.ok(p.decisions.some((d) => d.verdict === 'deny' && d.host === 'example.org'))
    assert.ok(p.decisions.some((d) => d.method === 'CONNECT'))
    assert.ok(p.decisions.every((d) => d.session === 's1'))
  } finally {
    p.server.close()
    target.close()
  }
})

test('proxy: private addresses are refused unless allowPrivate (production default)', async () => {
  const target = await startTarget()
  const port = target.address().port
  const p = await startProxy(['localhost'], [port], false)
  try {
    const res = await getViaProxy(p.socketPath, `http://localhost:${port}/`)
    assert.equal(res.status, 403)
  } finally {
    p.server.close()
    target.close()
  }
})

test('forwarder.py bridges a TCP proxy port to the unix socket', async () => {
  const target = await startTarget()
  const port = target.address().port
  const p = await startProxy(['localhost'], [port])
  const listen = 20000 + Math.floor(Math.random() * 20000)
  const forwarder = spawn(
    'python3',
    [
      path.join(REPO, 'plugins/sandbox-egress/forwarder/forward.py'),
      '--listen',
      `127.0.0.1:${listen}`,
      '--socket',
      p.socketPath,
    ],
    { stdio: 'ignore' },
  )
  try {
    await new Promise((resolve) => setTimeout(resolve, 500))
    const body = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: listen,
          method: 'GET',
          path: `http://localhost:${port}/`,
          headers: { host: `localhost:${port}` },
        },
        (res) => {
          let text = ''
          res.on('data', (chunk) => (text += chunk))
          res.on('end', () => resolve(text))
        },
      )
      req.on('error', reject)
      req.end()
    })
    assert.equal(body, 'hello-from-target')
  } finally {
    forwarder.kill()
    p.server.close()
    target.close()
  }
})

test('connectAny: falls back across addresses (localhost resolving to ::1 first)', async () => {
  const server = net.createServer((sock) => {
    sock.on('error', () => {})
    sock.end('hi')
  })
  server.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))

  const dead = net.createServer()
  dead.listen(0, '127.0.0.1')
  await new Promise((resolve) => dead.once('listening', resolve))
  const deadPort = dead.address().port
  dead.close()

  try {
    const addrs = [{ address: '::1' }, { address: '127.0.0.1' }]
    const sock = await connectAny(addrs, server.address().port)
    assert.ok(sock.remoteAddress)
    sock.destroy()
    await assert.rejects(connectAny(addrs, deadPort))
  } finally {
    server.close()
  }
})
