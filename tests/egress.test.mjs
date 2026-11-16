import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { isPrivateIp, matches, parseAllow } from '../plugins/sandbox-egress/proxy/filter.mjs'

const REPO = process.env.REPO || process.cwd()

test('filter: private ranges', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '::1', 'fe80::1', 'fd00::1', '::ffff:10.0.0.1', '0.0.0.0'])
    assert.ok(isPrivateIp(ip), ip)
  for (const ip of ['8.8.8.8', '1.1.1.1', '151.101.1.1', '2606:4700::1111']) assert.ok(!isPrivateIp(ip), ip)
})

test('filter: allowlist matching', () => {
  const a = parseAllow('# c\nexample.com\n*.pypi.org\n\n')
  assert.ok(matches(a, 'example.com'))
  assert.ok(!matches(a, 'www.example.com'))
  assert.ok(!matches(a, 'evilexample.com'))
  assert.ok(matches(a, 'files.pypi.org'))
  assert.ok(!matches(a, 'pypi.org'))
  assert.ok(matches(a, 'EXAMPLE.com'))
})

async function setup(allowText) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'egress-'))
  const allowFile = path.join(dir, 'allow.txt'); fs.writeFileSync(allowFile, allowText)
  const target = http.createServer((q, r) => r.end('hello-from-target')).listen(0, '127.0.0.1')
  await new Promise((r) => target.once('listening', r))
  const tport = target.address().port
  const pport = 20000 + Math.floor(Math.random() * 20000)
  const secret = 's3cret'
  const p = spawn(process.execPath, [path.join(REPO, 'plugins/sandbox-egress/proxy/egress-proxy.mjs')], {
    env: { PATH: process.env.PATH, EGRESS_SECRET: secret, EGRESS_ALLOW_FILE: allowFile, EGRESS_PORT: String(pport), EGRESS_HOST: '127.0.0.1', EGRESS_PORTS: `80,443,${tport}`, EGRESS_TEST_ALLOW_PRIVATE: '1' },
    stdio: ['ignore', 'pipe', 'inherit'] })
  const logs = []
  let buf = ''
  p.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { try { logs.push(JSON.parse(buf.slice(0, i))) } catch {} buf = buf.slice(i + 1) } })
  await new Promise((r) => { const t = setInterval(() => { if (logs.some((l) => l.event === 'listening')) { clearInterval(t); r() } }, 20) })
  const tok = (s) => crypto.createHmac('sha256', secret).update(s).digest('hex').slice(0, 32)
  const auth = (s, t = tok(s)) => 'Basic ' + Buffer.from(`${s}:${t}`).toString('base64')
  return { dir, allowFile, tport, pport, logs, auth, tok, stop() { p.kill(); target.close() } }
}

const viaProxy = (e, url, headers = {}) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port: e.pport, method: 'GET', path: url, headers: { host: new URL(url).host, ...headers } }, (res) => {
    let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => resolve({ status: res.statusCode, body: b }))
  })
  req.on('error', reject); req.end()
})
const connect = (e, hostport, headers = {}) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port: e.pport, method: 'CONNECT', path: hostport, headers })
  req.on('connect', (res, sock) => { resolve({ status: res.statusCode, sock }) })
  req.on('response', (res) => resolve({ status: res.statusCode }))
  req.on('error', reject); req.end()
})

test('proxy: auth, allowlist, IPs, ports, CONNECT, reload, logging', async () => {
  const e = await setup('localhost\n')
  try {
    const url = `http://localhost:${e.tport}/`
    assert.equal((await viaProxy(e, url)).status, 407, 'no auth')
    assert.equal((await viaProxy(e, url, { 'proxy-authorization': e.auth('s1', 'bad') })).status, 407, 'bad token')
    assert.equal((await viaProxy(e, url, { 'proxy-authorization': e.auth('s1', e.tok('other')) })).status, 407, 'token for another session')
    const ok = await viaProxy(e, url, { 'proxy-authorization': e.auth('s1') })
    assert.equal(ok.status, 200); assert.equal(ok.body, 'hello-from-target')
    const denied = await viaProxy(e, `http://example.org:${e.tport}/`, { 'proxy-authorization': e.auth('s1') })
    assert.equal(denied.status, 403)
    const ip = await viaProxy(e, `http://127.0.0.1:${e.tport}/`, { 'proxy-authorization': e.auth('s1') })
    assert.equal(ip.status, 403, 'IP literal refused even though listening')
    const port = await viaProxy(e, 'http://localhost:22/', { 'proxy-authorization': e.auth('s1') })
    assert.equal(port.status, 403, 'port not allowed')
    // CONNECT to allowed host
    const c = await connect(e, `localhost:${e.tport}`, { 'proxy-authorization': e.auth('s2') })
    assert.equal(c.status, 200)
    const reply = await new Promise((r) => { let b = ''; c.sock.on('data', (d) => { b += d; if (b.includes('hello-from-target')) r(b) }); c.sock.write(`GET / HTTP/1.0\r\nhost: localhost\r\n\r\n`) })
    assert.match(reply, /hello-from-target/); c.sock.destroy()
    assert.equal((await connect(e, 'example.org:443', { 'proxy-authorization': e.auth('s2') })).status, 403)
    assert.equal((await connect(e, `localhost:${e.tport}`)).status, 407)
    // allowlist reload
    fs.writeFileSync(e.allowFile, 'example.org\n')
    await new Promise((r) => setTimeout(r, 20)); fs.utimesSync(e.allowFile, new Date(), new Date(Date.now() + 5000))
    assert.equal((await viaProxy(e, url, { 'proxy-authorization': e.auth('s1') })).status, 403, 'localhost no longer allowed')
    // logs attribute sessions and verdicts
    await new Promise((r) => setTimeout(r, 100))
    const ds = e.logs.filter((l) => l.verdict)
    assert.ok(ds.some((l) => l.session === 's1' && l.verdict === 'allow'))
    assert.ok(ds.some((l) => l.session === 's1' && l.verdict === 'deny' && l.host === 'example.org'))
    assert.ok(ds.some((l) => l.session === 's2' && l.method === 'CONNECT'))
  } finally { e.stop() }
})

test('proxy: private addresses refused without test flag', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'egress-'))
  fs.writeFileSync(path.join(dir, 'a'), 'localhost\n')
  const pport = 20000 + Math.floor(Math.random() * 20000)
  const p = spawn(process.execPath, [path.join(REPO, 'plugins/sandbox-egress/proxy/egress-proxy.mjs')], {
    env: { PATH: process.env.PATH, EGRESS_SECRET: 'x', EGRESS_ALLOW_FILE: path.join(dir, 'a'), EGRESS_PORT: String(pport), EGRESS_HOST: '127.0.0.1', EGRESS_PORTS: '80,443,8080' }, stdio: 'ignore' })
  try {
    await new Promise((r) => setTimeout(r, 400))
    const t = crypto.createHmac('sha256', 'x').update('s').digest('hex').slice(0, 32)
    const e = { pport }
    const r = await viaProxy(e, 'http://localhost:8080/', { 'proxy-authorization': 'Basic ' + Buffer.from('s:' + t).toString('base64') })
    assert.equal(r.status, 403)
  } finally { p.kill() }
})

test('proxy: refuses to start without secret', async () => {
  const p = spawn(process.execPath, [path.join(REPO, 'plugins/sandbox-egress/proxy/egress-proxy.mjs')], { env: { PATH: process.env.PATH }, stdio: 'ignore' })
  const code = await new Promise((r) => p.on('exit', r))
  assert.equal(code, 2)
})

test('connectAny: falls back across addresses (e.g. localhost resolving to ::1 first on a v4-only server)', async () => {
  const { connectAny } = await import('../plugins/sandbox-egress/proxy/filter.mjs')
  const srv = net.createServer((s) => { s.on('error', () => {}); s.end('hi') }).listen(0, '127.0.0.1')
  await new Promise((r) => srv.once('listening', r))
  const dead = net.createServer().listen(0, '127.0.0.1'); await new Promise((r) => dead.once('listening', r)); const deadPort = dead.address().port; dead.close()
  try {
    const sock = await connectAny([{ address: '::1' }, { address: '127.0.0.1' }], srv.address().port)
    assert.ok(sock.remoteAddress)
    sock.destroy()
    await assert.rejects(connectAny([{ address: '::1' }, { address: '127.0.0.1' }], deadPort))
  } finally { srv.close() }
})
