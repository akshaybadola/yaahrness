/**
 * kernel/serve.ts on a unix socket (`--socket <path>` or HARNESS_SOCKET): the API answers over the
 * socket, the socket is mode 0600, no TCP port opens (not even PORT), a stale socket is replaced,
 * a regular file at the path is refused, and the socket is removed on SIGTERM.
 *
 * Example:
 *   REPO=$PWD node --test tests/socket.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { REPO, tmp, until } from './helpers.mjs'

/** A TCP port nothing listens on right now. */
async function freePort() {
  const s = net.createServer()
  await new Promise((r) => s.listen(0, '127.0.0.1', r))
  const { port } = s.address()
  await new Promise((r) => s.close(r))
  return port
}

/** GET over the unix socket: resolves {status, json}. */
function get(socketPath, p, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: p, headers }, (res) => {
      let body = ''
      res.on('data', (d) => (body += d))
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(body || 'null') }))
    })
    req.on('error', reject)
    req.end()
  })
}

/** Start serve.ts with the given args and env; resolves {child, out(), exited}. */
function serve(args, env) {
  const home = tmp('sock-h-')
  const config = path.join(home, 'harness.config.yaml')
  fs.writeFileSync(config, 'plugins:\n  enabled: [notify]\nlog:\n  console: stderr\n')
  let out = ''
  const child = spawn(process.execPath, [path.join(REPO, 'kernel/serve.ts'), ...args], {
    cwd: REPO,
    env: {
      ...process.env,
      HARNESS_HOME: path.join(home, 'data'),
      HARNESS_CONFIG: config,
      HARNESS_PLUGINS: '',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (d) => (out += d))
  child.stderr.on('data', (d) => (out += d))
  const exited = new Promise((r) => child.on('exit', (code) => r(code)))
  return { child, home, out: () => out, exited }
}

/** Can a TCP connection to 127.0.0.1:port be opened? */
function tcpOpen(port) {
  return new Promise((resolve) => {
    const c = net.connect(port, '127.0.0.1')
    c.on('connect', () => (c.destroy(), resolve(true)))
    c.on('error', () => resolve(false))
  })
}

test('serve --socket: API over a 0600 unix socket, no TCP port, socket removed on stop', async () => {
  const dir = tmp('sock-')
  const sock = path.join(dir, 'k.sock')
  fs.writeFileSync(sock, '') // a stale file that is NOT a socket: refused
  const port = await freePort()
  const refused = serve(['--socket', sock], { PORT: String(port) })
  assert.notEqual(await refused.exited, 0)
  assert.match(refused.out(), /not a socket: refusing/)
  fs.unlinkSync(sock)

  const s = serve(['--socket', sock], { PORT: String(port) })
  try {
    await until(() => s.out().includes('listening on unix:'), 15000, 'socket listening')
    assert.equal(fs.statSync(sock).mode & 0o777, 0o600)
    assert.equal(fs.lstatSync(sock).isSocket(), true)
    const hello = await get(sock, '/api/hello')
    assert.equal(hello.status, 200)
    assert.equal(hello.json.authenticated, false)
    const token = fs.readFileSync(path.join(s.home, 'data', 'api-token'), 'utf8').trim()
    assert.equal((await get(sock, '/api/sessions', { 'x-harness-token': token })).status, 200)
    assert.equal((await get(sock, '/api/sessions')).status, 403, 'still needs the token')
    assert.equal(await tcpOpen(port), false, 'no TCP port opened')
    assert.doesNotMatch(s.out(), /login link/)
  } finally {
    s.child.kill('SIGTERM')
    await s.exited
  }
  assert.equal(fs.existsSync(sock), false, 'socket removed')
})

test('HARNESS_SOCKET: same as --socket; a live socket is refused, a dead one replaced', async () => {
  const sock = path.join(tmp('sock-'), 'k.sock')
  // a socket left behind by a server that was killed (SIGKILL does not unlink it)
  const dead = spawn(process.execPath, [
    '-e',
    "require('net').createServer().listen(process.argv[1]); setInterval(() => {}, 1000)",
    sock,
  ])
  await until(() => fs.existsSync(sock), 5000, 'stale socket')
  // while that server lives, its socket is not taken over
  const live = serve([], { HARNESS_SOCKET: sock })
  assert.notEqual(await live.exited, 0)
  assert.match(live.out(), /another server is listening/)
  dead.kill('SIGKILL')
  await new Promise((r) => dead.on('exit', r))
  assert.equal(fs.lstatSync(sock).isSocket(), true)
  const s = serve([], { HARNESS_SOCKET: sock })
  try {
    await until(() => s.out().includes('listening on unix:'), 15000, 'socket listening')
    assert.equal((await get(sock, '/api/hello')).status, 200)
  } finally {
    s.child.kill('SIGTERM')
    await s.exited
  }
})
