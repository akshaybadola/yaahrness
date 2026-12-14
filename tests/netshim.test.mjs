/**
 * netshim: forwarding a connection must leave the plugin's stdout blocking. Readable.pipe reads
 * process.stdout, and creating it sets O_NONBLOCK on the fd the plugin shares; big JSON lines then
 * broke half-written ("non-JSON line on stdout" for every PDF reply of discovery).
 *
 * Example:
 *   REPO=$PWD node --test tests/netshim.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import path from 'node:path'
import { spawn, execFileSync } from 'node:child_process'
import { REPO, tmp } from './helpers.mjs'

let py = true
try {
  execFileSync('python3', ['--version'])
} catch {
  py = false
}

test(
  'netshim: a proxied connection leaves the plugin stdout blocking',
  { skip: !py && 'python3 missing' },
  async () => {
    const sock = path.join(tmp('shim-'), 'net.sock')
    const upstream = net.createServer((c) => c.end('hi'))
    await new Promise((r) => upstream.listen(sock, r))
    const port = 30000 + Math.floor(Math.random() * 20000)
    const script = [
      'import os, socket, sys',
      `s = socket.create_connection(("127.0.0.1", ${port}))`,
      'got = s.recv(10); s.close()',
      'import time; time.sleep(0.2)',
      'sys.stderr.write(f"{got!r} {os.get_blocking(1)}\\n")',
    ].join('\n')
    const child = spawn(
      process.execPath,
      [path.join(REPO, 'kernel/netshim.ts'), sock, String(port), '--', 'python3', '-c', script],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    )
    let err = ''
    child.stderr.on('data', (d) => (err += d))
    child.stdout.resume()
    const code = await new Promise((r) => child.on('exit', r))
    upstream.close()
    assert.equal(code, 0, err)
    assert.match(err, /b'hi' True/, err)
  },
)
