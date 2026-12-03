/**
 * Process plugin tests: the JSON-lines protocol against the Python example plugin (echo-py) and a
 * crashing plugin. Skipped when python3 is missing.
 *
 * Example:
 *   REPO=$PWD node --test tests/procplugin.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { boot, newSession, events, until, allowAll } from './helpers.mjs'

let py = true
try {
  execFileSync('python3', ['--version'])
} catch {
  py = false
}
const t = { skip: !py && 'python3 missing' }
/** Dispatch a tool call with a random id. */
const d = (b, s, name, args, id = 'p' + Math.random().toString(36).slice(2, 6), o) =>
  b.kernel.tools.dispatch(s, { id, name, args }, o)

test('process plugin: tools register through the same dispatcher; echo; log RPC', t, async () => {
  const b = await boot({ plugins: ['echo-py'] })
  try {
    assert.equal(b.kernel.plugins.get('echo-py').status, 'loaded')
    const s = newSession(b)
    assert.equal((await d(b, s, 'py_echo', { text: 'héllo' })).content, 'héllo')
    const r = await d(b, s, 'py_stats', {})
    assert.ok(JSON.parse(r.content).tool_call >= 2)
    assert.equal(
      (await d(b, s, 'py_echo', {})).ok,
      false,
      'validated by the kernel, not the plugin',
    )
    assert.deepEqual(b.kernel.tools.list().find((x) => x.name === 'py_slow').tier, 'ACT')
  } finally {
    await b.close()
  }
})

test(
  'process plugin: progress streams, cancel stops the work, event subscription works',
  t,
  async () => {
    const b = await boot({ plugins: ['echo-py'] })
    try {
      allowAll(b) // py_slow is ACT: without an allowing policy it would wait for a human
      const s = newSession(b)
      const prog = []
      b.kernel.ephemeral.on('e', (e) => e.type === 'progress' && prog.push(e.data.text))
      const ac = new AbortController()
      const p = d(b, s, 'py_slow', { n: 50 }, 'slow', { signal: ac.signal })
      await until(() => prog.length >= 2, 3000, 'progress')
      ac.abort()
      const t0 = Date.now()
      const r = await p
      assert.equal(r.aborted, true)
      assert.ok(Date.now() - t0 < 3000)
      b.kernel.store.open(s).append('inject', { source: 'watchdog', text: 'ping' })
      await until(() => events(b, s, 'note').length, 3000, 'plugin note from event subscription')
    } finally {
      await b.close()
    }
  },
)

test(
  'process plugin: gets a minimal environment (no secrets) and dies with the kernel',
  t,
  async () => {
    const b = await boot({
      plugins: ['env-dump'],
      env: { AZURE_API_KEY: 'sekrit-value', OPENAI_API_KEY: 'sekrit2' },
    })
    const r = JSON.parse((await d(b, newSession(b), 'env_dump', {})).content)
    assert.ok(!r.env.some((k) => /KEY|SECRET|TOKEN|AZURE|OPENAI/.test(k)), r.env.join(','))
    assert.ok(r.env.includes('HARNESS_PLUGIN_ID'))
    // confined plugins live in their own pid namespace: watch the host-side pid
    const pid = b.kernel.plugins.get('env-dump').manifest.pid
    await b.close()
    await until(
      () => {
        try {
          process.kill(pid, 0)
          return false
        } catch {
          return true
        }
      },
      5000,
      'plugin process to exit',
    )
  },
)

test(
  'process plugin: one that exits during the handshake is reported failed, others unaffected',
  t,
  async () => {
    const b = await boot({ plugins: ['crash-proc', 'echo-py'] })
    try {
      assert.equal(b.kernel.plugins.get('crash-proc').status, 'failed')
      assert.equal(b.kernel.plugins.get('echo-py').status, 'loaded')
    } finally {
      await b.close()
    }
  },
)
