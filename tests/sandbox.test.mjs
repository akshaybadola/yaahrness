/**
 * Sandbox + code-exec tests against the podman stub: file persistence, timeouts, output caps,
 * path traversal, symlink escapes, fork copies and hardening flags in the podman command line.
 *
 * Example:
 *   REPO=$PWD node --test tests/sandbox.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { boot, newSession, events, until, allowAll } from './helpers.mjs'

const P = ['sandbox-podman', 'code-exec']
/** Dispatch a tool call with a random id. */
const run = (b, s, name, args, id = 'x' + Math.random().toString(36).slice(2, 6), opts) =>
  b.kernel.tools.dispatch(s, { id, name, args }, opts)

/** boot() with an allow-all policy: these tests are about the sandbox, not approvals (ACT fails closed). */
async function bootAllowed(options) {
  const b = await boot(options)
  allowAll(b)
  return b
}

test('sandbox: python, bash, files persist across calls, workspace per session', async () => {
  const b = await bootAllowed({ plugins: P, stub: true })
  try {
    allowAll(b)
    const s1 = newSession(b),
      s2 = newSession(b)
    const r = await run(b, s1, 'run_code', {
      language: 'python',
      code: 'print(6*7)\nopen("note.txt","w").write("kept")',
    })
    assert.ok(r.ok, r.content)
    assert.match(r.content, /42/)
    assert.ok(r.data.files.some((f) => f.path === 'note.txt'))
    assert.match((await run(b, s1, 'bash', { command: 'cat note.txt' })).content, /kept/)
    assert.doesNotMatch(
      (await run(b, s2, 'bash', { command: 'cat note.txt || echo none' })).content,
      /kept/,
    )
    const bad = await run(b, s1, 'run_code', {
      language: 'python',
      code: 'import sys; sys.exit(3)',
    })
    assert.equal(bad.ok, false)
    assert.equal(bad.data.exitCode, 3)
  } finally {
    await b.close()
  }
})

test('sandbox: container flags are the hardened ones; network none by default; one container per session', async () => {
  const b = await bootAllowed({ plugins: P, stub: true })
  try {
    const s = newSession(b)
    await run(b, s, 'bash', { command: 'true' })
    await run(b, s, 'bash', { command: 'true' })
    const runs = b.stubArgv().filter((a) => a[0] === 'run')
    assert.equal(runs.length, 1)
    const f = runs[0].join(' ')
    for (const want of [
      '--network=none',
      '--read-only',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--pids-limit',
      '--memory',
      '--cpus',
    ]) {
      assert.ok(f.includes(want), want)
    }
    assert.ok(
      !f.includes('--user=') && !f.includes('--userns='),
      'image USER, podman default userns',
    )
    assert.ok(f.includes(`--volume=chatsbx-ws-${s}:/work `), 'workspace is a named volume')
    assert.ok(f.includes('--workdir=/work'))
    assert.ok(!f.includes('--env='), 'no hardcoded environment')
    assert.ok(!f.includes('--privileged') && !f.includes('--network=host'))
  } finally {
    await b.close()
  }
})

test('sandbox: stopping the kernel removes every container with one podman call inside the deadline, even when podman is slow', async () => {
  // a slow podman (0.7 s per container): the old kill + rm one by one took 1.4 s each, 7 s for
  // five, longer than the gateway waits before killing a kernel
  const b = await bootAllowed({ plugins: P, stub: true, env: { STUB_DELAY_MS: '700' } })
  const stopped = []
  try {
    for (let i = 0; i < 5; i += 1) {
      const s = newSession(b)
      await run(b, s, 'bash', { command: 'true' })
    }
    assert.equal(fs.readdirSync(path.join(b.stubDir, 'containers')).length, 5)
    const t0 = Date.now()
    await b.kernel.stop()
    stopped.push(Date.now() - t0)
    const rms = b.stubArgv().filter((a) => a[0] === 'rm')
    assert.equal(rms.length, 1, 'one rm for all containers')
    assert.deepEqual(rms[0].slice(0, 4), ['rm', '-f', '-t', '0'])
    assert.equal(rms[0].length, 4 + 5)
    assert.equal(b.stubArgv().filter((a) => a[0] === 'kill').length, 0)
    assert.equal(fs.readdirSync(path.join(b.stubDir, 'containers')).length, 0)
    assert.ok(stopped[0] < 6000, `stop took ${stopped[0]} ms`)
  } finally {
    await b.close()
  }
})

test('sandbox: timeout kills the container and reports it; the next call still works', async () => {
  const b = await bootAllowed({ plugins: P, stub: true })
  try {
    const s = newSession(b)
    const r = await run(b, s, 'run_code', {
      language: 'python',
      code: 'import time; time.sleep(30)',
      timeout_seconds: 1,
    })
    assert.equal(r.data.timedOut, true)
    assert.equal(r.ok, false)
    assert.ok(b.stubArgv().some((a) => a[0] === 'kill' || a[0] === 'rm'))
    assert.match((await run(b, s, 'bash', { command: 'echo alive' })).content, /alive/)
  } finally {
    await b.close()
  }
})

test('sandbox: Stop (abort) cancels a running command', async () => {
  const b = await bootAllowed({ plugins: P, stub: true })
  try {
    const s = newSession(b)
    const ac = new AbortController()
    const p = run(b, s, 'bash', { command: 'sleep 30' }, 'ab', { signal: ac.signal })
    await until(() => b.stubArgv().some((a) => a[0] === 'exec'), 3000)
    ac.abort()
    const t = Date.now()
    const r = await p
    assert.equal(r.aborted, true)
    assert.ok(Date.now() - t < 5000)
  } finally {
    await b.close()
  }
})

test('sandbox: readFile refuses traversal and symlink escapes; file route enforces token + CSP', async () => {
  const b = await bootAllowed({ plugins: P, stub: true })
  try {
    const s = newSession(b)
    const sb = b.kernel.services.get('sandbox').impl
    await run(b, s, 'bash', {
      command:
        'echo secret > /etc/hosts.copy 2>/dev/null; echo ok > a.txt; ln -s /etc/passwd link.txt; mkdir -p d',
    })
    assert.ok((await sb.readFile(s, 'a.txt')).size > 0)
    for (const p of ['../x', '/etc/passwd', 'link.txt', '..%2f..', 'nope.txt']) {
      await assert.rejects(sb.readFile(s, p), (e) => [400, 403, 404].includes(e.status), p)
    }
    const q = `session=${s}&path=a.txt`
    assert.equal((await b.api('GET', `/code-exec/file?${q}`, null, { token: '' })).status, 403)
    const r = await b.api('GET', `/code-exec/file?${q}&token=${b.kernel.token}`)
    assert.equal(r.status, 200)
    assert.match(r.headers.get('content-security-policy'), /sandbox/)
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(
      (await b.api('GET', `/code-exec/file?session=${s}&path=link.txt&token=${b.kernel.token}`))
        .status >= 400,
      true,
    )
  } finally {
    await b.close()
  }
})

test('sandbox: fork clones the workspace; delete removes it', async () => {
  const b = await bootAllowed({ plugins: [...P, 'ui-web'], stub: true })
  try {
    const s = newSession(b)
    const sb = b.kernel.services.get('sandbox').impl
    await run(b, s, 'bash', { command: 'echo mine > f.txt' })
    const ev = b.kernel.store.open(s).read().at(-1)
    const f = (await b.api('POST', `/sessions/${s}/fork`, { at: ev.seq })).json.id
    assert.match((await run(b, f, 'bash', { command: 'cat f.txt' })).content, /mine/)
    assert.ok(b.stubArgv().some((a) => a[0] === 'run' && a.includes('/from/.')))
    await b.api('DELETE', `/sessions/${f}`)
    assert.ok(!fs.existsSync(path.join(b.stubDir, 'volumes', sb.volumeName(f))))
    assert.match((await run(b, s, 'bash', { command: 'cat f.txt' })).content, /mine/)
  } finally {
    await b.close()
  }
})

test('sandbox: health reports missing podman image and failing run is an error result', async () => {
  let b = await bootAllowed({ plugins: P, stub: true, env: { STUB_MISSING: '1' } })
  try {
    const h = (await b.api('GET', '/code-exec/health')).json
    assert.equal(h.ok, false)
    assert.match(h.problems.join(' '), /image/i)
  } finally {
    await b.close()
  }
  b = await bootAllowed({ plugins: P, stub: true, env: { STUB_FAIL_RUN: '1' } })
  try {
    const r = await run(b, newSession(b), 'bash', { command: 'true' })
    assert.equal(r.ok, false)
  } finally {
    await b.close()
  }
})

test('sandbox: invalid session ids never touch the filesystem', async () => {
  const b = await bootAllowed({ plugins: P, stub: true })
  try {
    const sb = b.kernel.services.get('sandbox').impl
    await assert.rejects(sb.exec({ session: '../evil', argv: ['true'] }), /invalid session/)
  } finally {
    await b.close()
  }
})

test('sandbox: run_code writes its file through the container (exec -i), never on the host', async () => {
  const b = await bootAllowed({ plugins: P, stub: true })
  try {
    allowAll(b)
    const s = newSession(b)
    const r = await run(b, s, 'run_code', { language: 'python', code: 'print("via-stdin")' })
    assert.ok(r.ok, r.content)
    assert.match(r.content, /via-stdin/)
    const write = b.stubArgv().find((a) => a[0] === 'exec' && a[1] === '-i')
    assert.ok(write, 'file written with podman exec -i')
    assert.deepEqual(write.slice(-2), ['sh', '/work/main.py'])
    const sb = b.kernel.services.get('sandbox').impl
    assert.equal((await sb.readFile(s, 'main.py')).data.toString(), 'print("via-stdin")')
    await sb.writeFile(s, 'sub/dir/x.bin', Buffer.from([0, 1, 2, 255]))
    assert.deepEqual([...(await sb.readFile(s, 'sub/dir/x.bin')).data], [0, 1, 2, 255])
    assert.ok((await sb.listFiles(s)).some((f) => f.path === 'sub/dir/x.bin' && f.size === 4))
    await assert.rejects(sb.writeFile(s, '../escape', 'x'), (e) => e.status === 400)
  } finally {
    await b.close()
  }
})

test('sandbox: the admin controls workdir, env file, user, read-only, workspace and extra args', async () => {
  const envFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sbenv-')), 'sandbox.env')
  fs.writeFileSync(envFile, '# comment\nFROM_FILE=yes\n')
  const b = await bootAllowed({
    plugins: P,
    stub: true,
    env: {
      SANDBOX_WORKDIR: '/srv/ws',
      SANDBOX_ENV_FILE: envFile,
      SANDBOX_USER: '1000:1000',
      SANDBOX_READ_ONLY: '0',
      SANDBOX_WORKSPACE: 'bind',
      SANDBOX_RUN_ARGS: '["--gpus=all", "--volume=agent-home:/home/agent"]',
    },
    // an empty shell variable counts as unset: an empty tmpfs (none) is said in the config file
    config: {
      plugins: { config: { 'sandbox-podman': { env: { FROM_CONFIG: 'ok' }, tmpfs: '' } } },
    },
  })
  try {
    allowAll(b)
    const s = newSession(b)
    const r = await run(b, s, 'bash', {
      command: 'echo $FROM_FILE $FROM_CONFIG > out.txt; cat out.txt',
    })
    assert.match(r.content, /yes ok/)
    const f = b
      .stubArgv()
      .find((a) => a[0] === 'run')
      .join(' ')
    assert.ok(f.includes(`--env-file=${envFile}`))
    assert.ok(f.includes('--user=1000:1000'))
    assert.ok(f.includes('--workdir=/srv/ws'))
    assert.ok(f.includes('--gpus=all') && f.includes('--volume=agent-home:/home/agent'))
    assert.ok(!f.includes('--read-only') && !f.includes('--tmpfs'))
    const sb = b.kernel.services.get('sandbox').impl
    assert.ok(f.includes(`--volume=${sb.hostDir(s)}:/srv/ws:Z`))
    assert.ok(fs.existsSync(path.join(sb.hostDir(s), 'out.txt')))
    assert.equal(sb.capabilities().workdir, '/srv/ws')
  } finally {
    await b.close()
  }
})

test('contract: code-exec runs on any sandbox backend (in-memory fake, no podman)', async () => {
  const b = await bootAllowed({ plugins: ['sandbox-fake', 'code-exec'] })
  try {
    allowAll(b)
    const s = newSession(b)
    const r = await run(b, s, 'run_code', { language: 'python', code: 'print(42)\n' })
    assert.ok(r.ok, r.content)
    assert.match(r.content, /ran main\.py: print\(42\)/)
    assert.match((await run(b, s, 'bash', { command: 'echo hi > a.txt' })).content, /exit code: 0/)
    const file = await b.api(
      'GET',
      `/code-exec/file?session=${s}&path=a.txt&token=${b.kernel.token}`,
    )
    assert.equal(file.status, 200)
    assert.equal(file.text, 'hi\n')
    const bad = await b.api('GET', `/code-exec/file?session=${s}&path=../x&token=${b.kernel.token}`)
    assert.equal(bad.status, 400)
    const calls = b.kernel.services.get('sandbox').impl.calls
    assert.deepEqual(calls[0], ['writeFile', s, 'main.py'])
  } finally {
    await b.close()
  }
})

test('sandbox: spawn keeps a process with pipes; it dies with the container', async () => {
  const b = await bootAllowed({ plugins: P, stub: true })
  try {
    const s = newSession(b)
    const sb = b.kernel.services.get('sandbox').impl
    const p = await sb.spawn(s, [
      'python3',
      '-u',
      '-c',
      'import sys\nfor l in sys.stdin: print(l.strip().upper(), flush=True)',
    ])
    let out = ''
    p.stdout.on('data', (d) => (out += d))
    p.stdin.write('hello\n')
    await until(() => out.includes('HELLO'), 5000, 'echo')
    p.stdin.write('again\n')
    await until(() => out.includes('AGAIN'), 5000, 'second line')
    await sb.reset(s)
    const code = await Promise.race([
      p.exited,
      new Promise((r) => setTimeout(() => r('alive'), 5000)),
    ])
    assert.notEqual(code, 'alive', 'spawned process ends with the container')
    await assert.rejects(sb.spawn(s, []), /argv/)
  } finally {
    await b.close()
  }
})
