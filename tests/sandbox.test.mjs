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
import path from 'node:path'
import { boot, newSession, events, until } from './helpers.mjs'

const P = ['sandbox-podman', 'code-exec']
/** Dispatch a tool call with a random id. */
const run = (b, s, name, args, id = 'x' + Math.random().toString(36).slice(2, 6), opts) =>
  b.kernel.tools.dispatch(s, { id, name, args }, opts)

test('sandbox: python, bash, files persist across calls, workspace per session', async () => {
  const b = await boot({ plugins: P, stub: true })
  try {
    b.kernel.tools.policies = []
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
  const b = await boot({ plugins: P, stub: true })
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
      f.includes(`--user=${process.getuid()}:${process.getgid()}`),
      'runs as the unprivileged host uid, not root',
    )
    assert.ok(!f.includes('--privileged') && !f.includes('--network=host'))
  } finally {
    await b.close()
  }
})

test('sandbox: timeout kills the container and reports it; the next call still works', async () => {
  const b = await boot({ plugins: P, stub: true })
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
  const b = await boot({ plugins: P, stub: true })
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
  const b = await boot({ plugins: P, stub: true })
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
  const b = await boot({ plugins: [...P, 'ui-web'], stub: true })
  try {
    const s = newSession(b)
    const sb = b.kernel.services.get('sandbox').impl
    await run(b, s, 'bash', { command: 'echo mine > f.txt' })
    const ev = b.kernel.store.open(s).read().at(-1)
    const f = (await b.api('POST', `/sessions/${s}/fork`, { at: ev.seq })).json.id
    assert.match((await run(b, f, 'bash', { command: 'cat f.txt' })).content, /mine/)
    await b.api('DELETE', `/sessions/${f}`)
    assert.ok(!fs.existsSync(sb.workspacePath(f)))
  } finally {
    await b.close()
  }
})

test('sandbox: health reports missing podman image and failing run is an error result', async () => {
  let b = await boot({ plugins: P, stub: true, env: { STUB_MISSING: '1' } })
  try {
    const h = (await b.api('GET', '/code-exec/health')).json
    assert.equal(h.ok, false)
    assert.match(h.problems.join(' '), /image/i)
  } finally {
    await b.close()
  }
  b = await boot({ plugins: P, stub: true, env: { STUB_FAIL_RUN: '1' } })
  try {
    const r = await run(b, newSession(b), 'bash', { command: 'true' })
    assert.equal(r.ok, false)
  } finally {
    await b.close()
  }
})

test('sandbox: invalid session ids never touch the filesystem', async () => {
  const b = await boot({ plugins: P, stub: true })
  try {
    const sb = b.kernel.services.get('sandbox').impl
    await assert.rejects(sb.exec({ session: '../evil', argv: ['true'] }), /invalid session/)
  } finally {
    await b.close()
  }
})
