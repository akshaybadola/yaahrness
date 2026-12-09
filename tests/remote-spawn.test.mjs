/**
 * sandbox.spawn and the blob store from a plugin host: the kernel keeps the spawned process and
 * forwards its output (kernel/remote.js withRemoteSpawn); the host rebuilds the stream form
 * (kernel/host/remote-k.js localSpawn), so the same plugin code runs in-process and in a host.
 *
 * Example:
 *   REPO=$PWD node --test tests/remote-spawn.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { boot, newSession, until } from './helpers.mjs'
import { withRemoteSpawn } from '../kernel/remote.ts'

/** Run one tool and return its content (asserting it succeeded). */
async function run(b, s, name, args = {}) {
  const r = await b.kernel.tools.dispatch(s, { id: 'c' + Math.random(), name, args })
  assert.equal(r.ok, true, r.content)
  return r.content
}

for (const mode of ['inproc', 'host:spawn']) {
  test(`spawn-demo (${mode}): a long-lived process with pipes, kill and exit code`, async () => {
    const b = await boot({
      plugins: ['sandbox-fake', 'spawn-demo'],
      config: { plugins: { runtime: { 'spawn-demo': mode } } },
    })
    try {
      const e = b.kernel.plugins.get('spawn-demo')
      assert.equal(e.status, 'loaded', e.error)
      assert.equal(e.mode, mode)
      const s = newSession(b)
      assert.equal(await run(b, s, 'sd_echo', { text: 'hello' }), 'hello')
      assert.equal(await run(b, s, 'sd_echo', { text: 'second line' }), 'second line')
      assert.notEqual(await run(b, s, 'sd_stop'), '0', 'killed, not a clean exit')
      const blob = JSON.parse(await run(b, s, 'sd_blob', { text: 'blob text' }))
      assert.equal(blob.back, 'blob text')
      assert.equal(b.kernel.blobs.getText(blob.blob), 'blob text')
      if (mode !== 'inproc') {
        assert.equal(b.kernel.remoteProcs.size, 0, 'nothing left running in the kernel')
      }
    } finally {
      await b.close()
    }
  })
}

test('remote spawn: processes are killed when the kernel stops or the plugin stops answering', async () => {
  const b = await boot({ plugins: ['sandbox-fake'] })
  const sandbox = b.kernel.services.get('sandbox').impl ?? b.kernel.services.get('sandbox')
  const svc = withRemoteSpawn(sandbox, { kernel: b.kernel, pluginId: 'x' })
  assert.equal(typeof svc.writeFile, 'function', 'other methods pass through')
  // a plugin whose callbacks fail (its host is gone): the process is killed
  const exits = []
  const h = await svc.spawn('s1', ['cat'], {
    onStdout: () => Promise.reject(new Error('connection closed')),
    onExit: (c) => exits.push(c),
  })
  await h.write('x\n')
  await until(() => !b.kernel.remoteProcs.has(h.id), 3000, 'killed after a failed callback')
  // the kernel stopping kills the rest
  const h2 = await svc.spawn('s1', ['cat'], { onExit: (c) => exits.push(c) })
  assert.ok(b.kernel.remoteProcs.has(h2.id))
  await b.close()
  await until(() => exits.length === 2, 3000, 'both exited')
})
