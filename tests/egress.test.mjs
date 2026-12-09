/**
 * Unit tests for the egress pieces without containers: allowlist matching, the nftables ruleset
 * and the host proxy (egress_proxy.py, started as a real process on a random port).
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
import { matches, parseAllow } from '../plugins/sandbox-egress/filter.js'
import { buildRules, proxyAddrFromHosts } from '../plugins/sandbox-podman/firewall.ts'

const REPO = process.env.REPO || process.cwd()
const SCRIPT = path.join(REPO, 'plugins/sandbox-egress/egress_proxy.py')

test('filter: allowlist matching', () => {
  const allow = parseAllow('# comment\nexample.com\n*.pypi.org\n\n')
  assert.ok(matches(allow, 'example.com'))
  assert.ok(!matches(allow, 'www.example.com'))
  assert.ok(!matches(allow, 'evilexample.com'))
  assert.ok(matches(allow, 'files.pypi.org'))
  assert.ok(!matches(allow, 'pypi.org'))
  assert.ok(matches(allow, 'EXAMPLE.com'))
})

test('firewall: ruleset drops everything but loopback and the proxy port', () => {
  const rules = buildRules('169.254.1.2', 3128)
  assert.match(rules, /^flush ruleset/)
  assert.match(rules, /hook output priority 0; policy drop;/)
  assert.match(rules, /hook input priority 0; policy drop;/)
  assert.match(rules, /ip daddr 169\.254\.1\.2 tcp dport 3128 accept/)
  assert.equal((rules.match(/accept/g) || []).length, 5)
  assert.match(buildRules('fd00::2', 8080), /ip6 daddr fd00::2 tcp dport 8080 accept/)
  assert.throws(() => buildRules('host.containers.internal', 3128), /not an IP/)
  assert.throws(() => buildRules('1.2.3.4; flush ruleset', 3128), /not an IP/)
  assert.throws(() => buildRules('1.2.3.4', 0), /invalid proxy port/)
})

test('firewall: proxy address comes from the container /etc/hosts (IPv4 preferred)', () => {
  const hosts =
    '127.0.0.1 localhost\n# 10.0.0.9 host.containers.internal\n' +
    'fd00::2 host.containers.internal\n169.254.1.2\thost.containers.internal host.docker.internal\n'
  assert.equal(proxyAddrFromHosts(hosts), '169.254.1.2')
  assert.equal(proxyAddrFromHosts('fd00::2 host.containers.internal\n'), 'fd00::2')
  assert.equal(proxyAddrFromHosts('127.0.0.1 localhost\n'), null)
})

/** Start a tiny HTTP server that answers every request with a fixed body. */
async function startTarget() {
  const server = http.createServer((req, res) => res.end('hello-from-target'))
  server.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  return server
}

/** A free TCP port on 127.0.0.1. */
async function freePort() {
  const server = net.createServer().listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}

/**
 * Start egress_proxy.py with a whitelist file; resolves when it listens.
 *
 * @param {string} whitelist  file contents
 * @param {string[]} [extra]  extra arguments (e.g. --allow-private)
 */
async function startProxy(whitelist, extra = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'egress-'))
  const file = path.join(dir, 'allow.txt')
  fs.writeFileSync(file, whitelist)
  const port = await freePort()
  const args = [SCRIPT, '--listen', '127.0.0.1', '--port', String(port), '--whitelist', file]
  const child = spawn('python3', [...args, ...extra], { stdio: ['ignore', 'ignore', 'pipe'] })
  let log = ''
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`proxy did not start: ${log}`)), 5000)
    child.stderr.on('data', (d) => {
      log += d
      if (/listening on/.test(log)) {
        clearTimeout(timer)
        resolve()
      }
    })
  })
  return { child, port, file, dir, log: () => log }
}

/** GET an absolute URL through the proxy. */
function getViaProxy(port, url) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method: 'GET', path: url, headers: { host: new URL(url).host } },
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

/** CONNECT through the proxy. Resolves {status, sock?}. */
function connectViaProxy(port, hostport) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'CONNECT', path: hostport })
    req.on('connect', (res, sock) => resolve({ status: res.statusCode, sock }))
    req.on('response', (res) => resolve({ status: res.statusCode }))
    req.on('error', reject)
    req.end()
  })
}

test('proxy: allowlist, IP literals, ports, CONNECT tunnel, reload on SIGHUP', async () => {
  const target = await startTarget()
  const tp = target.address().port
  const p = await startProxy(`localhost:${tp}\n`, ['--allow-private'])
  try {
    const ok = await getViaProxy(p.port, `http://localhost:${tp}/x`)
    assert.equal(ok.status, 200)
    assert.equal(ok.body, 'hello-from-target')

    assert.equal((await getViaProxy(p.port, 'http://example.org/')).status, 403)
    assert.equal((await getViaProxy(p.port, `http://127.0.0.1:${tp}/`)).status, 403)
    assert.equal((await connectViaProxy(p.port, 'localhost:22')).status, 403)

    const tunnel = await connectViaProxy(p.port, `localhost:${tp}`)
    assert.equal(tunnel.status, 200)
    tunnel.sock.write('GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n')
    let raw = ''
    for await (const chunk of tunnel.sock) {
      raw += chunk
    }
    assert.match(raw, /hello-from-target/)

    fs.writeFileSync(p.file, '# emptied\n')
    p.child.kill('SIGHUP')
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal((await getViaProxy(p.port, `http://localhost:${tp}/`)).status, 403)
    assert.match(p.log(), /DENY/)
  } finally {
    p.child.kill()
    target.close()
  }
})

test('proxy: hosts resolving to private addresses are refused (production default)', async () => {
  const target = await startTarget()
  const tp = target.address().port
  const p = await startProxy(`localhost:${tp}\n`)
  try {
    const r = await getViaProxy(p.port, `http://localhost:${tp}/`)
    assert.equal(r.status, 403)
    assert.match(r.body, /private address/)
  } finally {
    p.child.kill()
    target.close()
  }
})

test('proxy: "*." entries match subdomains only, "." entries include the apex', async () => {
  const p = await startProxy('*.wild.test\n.dot.test\n')
  try {
    // allowed names reach DNS (502 here, *.test never resolves); refused names get 403
    assert.equal((await getViaProxy(p.port, 'http://a.wild.test/')).status, 502)
    assert.equal((await getViaProxy(p.port, 'http://wild.test/')).status, 403)
    assert.equal((await getViaProxy(p.port, 'http://dot.test/')).status, 502)
    assert.equal((await getViaProxy(p.port, 'http://a.dot.test/')).status, 502)
  } finally {
    p.child.kill()
  }
})
