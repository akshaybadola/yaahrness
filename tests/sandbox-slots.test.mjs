/**
 * sandbox-podman with the slots service (docs/MANAGED_MODE.md, phase 1), against the podman stub:
 * with `limits.sandbox: 1` a second chat's sandbox is refused with the holder's title (tool
 * result and a `sandbox-podman.busy` event); "Stop that sandbox" (POST .../release) frees it; a
 * failed start, reset and delete give the slot back; containers carry `chatsbx.user` when the
 * config names the user; the busy report lists running commands.
 *
 * Example:
 *   REPO=$PWD node --test tests/sandbox-slots.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { boot, newSession, events, allowAll, until } from './helpers.mjs'

const P = ['slots', 'sandbox-podman', 'code-exec']

/** Dispatch a tool call with a random id. */
const run = (b, s, name, args) =>
  b.kernel.tools.dispatch(s, { id: 'x' + Math.random().toString(36).slice(2, 8), name, args })

/** Boot with one sandbox at a time, approvals out of the way. */
async function bootOne(extra = {}) {
  const b = await boot({
    plugins: P,
    stub: true,
    config: { plugins: { config: { slots: { limits: { sandbox: 1 } }, ...extra } } },
  })
  allowAll(b)
  return b
}

test('one sandbox at a time: the second chat is refused with the holder named; Stop that sandbox frees it', async () => {
  const b = await bootOne({ 'sandbox-podman': { tenant: 'alice' } })
  try {
    const slots = b.kernel.services.get('slots').impl
    const s1 = newSession(b, 'probe')
    const s2 = newSession(b, 'Essay scores')
    const ok = await run(b, s1, 'bash', { command: 'echo one' })
    assert.equal(ok.ok, true, ok.content)
    assert.deepEqual(
      (await slots.list('sandbox')).map((l) => [l.holder, l.label]),
      [[s1, 'probe']],
    )
    const runArgs = b.stubArgv().find((a) => a[0] === 'run')
    assert.ok(runArgs.includes('--label=chatsbx.user=alice'), runArgs.join(' '))
    assert.ok(runArgs.some((a) => a.startsWith('--label=chatsbx.owner=')))

    // renamed after its sandbox started: the refusal names it by its title now
    assert.equal(
      (await b.api('POST', `/sessions/${s1}/title`, { title: 'Probing BERT' })).status,
      200,
    )
    const refused = await run(b, s2, 'bash', { command: 'echo two' })
    assert.equal(refused.ok, false)
    assert.match(refused.content, /sandbox in use by chat "Probing BERT" \(1 at a time\)/)
    const [busy] = events(b, s2, 'sandbox-podman.busy')
    assert.deepEqual(busy.payload, {
      scope: 'user',
      limit: 1,
      holders: [{ session: s1, title: 'Probing BERT' }],
    })
    assert.equal(b.stubArgv().filter((a) => a[0] === 'run').length, 1, 'no second podman run')

    const stop = await b.api('POST', `/sandbox-podman/sessions/${s1}/release`)
    assert.equal(stop.status, 200, stop.text)
    assert.equal((await b.api('POST', '/sandbox-podman/sessions/..%2Fx/release')).status, 400)
    assert.equal((await run(b, s2, 'bash', { command: 'echo two' })).ok, true)
    assert.deepEqual(
      (await slots.list('sandbox')).map((l) => l.holder),
      [s2],
    )
    // the same chat keeps its slot across commands
    assert.equal((await run(b, s2, 'bash', { command: 'echo again' })).ok, true)
    assert.equal((await slots.list('sandbox')).length, 1)
  } finally {
    await b.close()
  }
})

test('a failed start, reset and delete give the slot back', async () => {
  const b = await bootOne()
  try {
    const slots = b.kernel.services.get('slots').impl
    const sandbox = b.kernel.services.get('sandbox').impl
    const s1 = newSession(b, 'one')
    const s2 = newSession(b, 'two')
    process.env.STUB_FAIL_RUN = '1'
    try {
      assert.equal((await run(b, s1, 'bash', { command: 'true' })).ok, false)
    } finally {
      delete process.env.STUB_FAIL_RUN
    }
    assert.deepEqual(await slots.list('sandbox'), [], 'failed start released')
    assert.equal((await run(b, s1, 'bash', { command: 'true' })).ok, true)
    await sandbox.reset(s1)
    assert.deepEqual(await slots.list('sandbox'), [], 'reset released')
    assert.equal((await run(b, s2, 'bash', { command: 'true' })).ok, true)
    const del = await b.api('DELETE', `/sessions/${s2}`)
    assert.equal(del.status, 200, del.text)
    await until(async () => (await slots.list('sandbox')).length === 0, 5000, 'delete released')
    assert.equal((await run(b, s1, 'bash', { command: 'true' })).ok, true)
  } finally {
    await b.close()
  }
})

test('no limit and no user label unless configured; a bad user name is not used', async () => {
  const b = await boot({
    plugins: P,
    stub: true,
    config: { plugins: { config: { 'sandbox-podman': { tenant: 'Bad Name!' } } } },
  })
  allowAll(b)
  try {
    for (const t of ['a', 'b', 'c']) {
      assert.equal((await run(b, newSession(b, t), 'bash', { command: 'true' })).ok, true)
    }
    const runs = b.stubArgv().filter((a) => a[0] === 'run')
    assert.equal(runs.length, 3)
    assert.ok(runs.every((a) => !a.some((x) => x.startsWith('--label=chatsbx.user'))))
  } finally {
    await b.close()
  }
})

test('sandbox busy(): commands running are reported', async () => {
  const b = await bootOne()
  try {
    const sandbox = b.kernel.services.get('sandbox').impl
    const s = newSession(b, 'slow')
    const call = run(b, s, 'bash', { command: 'sleep 1' })
    await until(() => sandbox.busy().length > 0, 5000, 'command running')
    assert.deepEqual(sandbox.busy(), [`command running in ${s}`])
    await call
    assert.deepEqual(sandbox.busy(), [])
  } finally {
    await b.close()
  }
})
