/**
 * slots plugin (service "slots"): no limit unless set; with `limits.sandbox: 1` a second holder is
 * refused with the first holder's label; the same holder gets its lease back; release frees the
 * slot; the limit applies live.
 *
 * Example:
 *   REPO=$PWD node --test tests/slots.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { boot } from './helpers.mjs'

test('slots: no limit unless one is set', async () => {
  const b = await boot({ plugins: ['slots'] })
  try {
    const slots = b.kernel.services.get('slots').impl
    for (const s of ['s1', 's2', 's3']) {
      assert.equal((await slots.acquire('sandbox', s)).ok, true)
    }
    assert.equal((await slots.list('sandbox')).length, 3)
  } finally {
    await b.close()
  }
})

test('slots: a limit refuses another holder, names the holder, frees on release', async () => {
  const b = await boot({
    plugins: ['slots'],
    config: { plugins: { config: { slots: { limits: { sandbox: 1 } } } } },
  })
  try {
    const slots = b.kernel.services.get('slots').impl
    const a = await slots.acquire('sandbox', 's1', { label: 'Probing BERT' })
    assert.equal(a.ok, true)
    const again = await slots.acquire('sandbox', 's1', { label: 'Probing BERT (renamed)' })
    assert.deepEqual(again, { ok: true, lease: a.lease }, 'same holder, same lease')
    assert.deepEqual(await slots.acquire('sandbox', 's2'), {
      ok: false,
      busy: [{ holder: 's1', label: 'Probing BERT (renamed)' }],
      limit: 1,
      scope: 'user',
    })
    assert.equal((await slots.acquire('other-kind', 's2')).ok, true, 'kinds are separate')
    await slots.release(a.lease)
    await slots.release('unknown-lease')
    const b2 = await slots.acquire('sandbox', 's2')
    assert.equal(b2.ok, true)
    const [held] = await slots.list('sandbox')
    assert.equal(held.holder, 's2')
    assert.equal(typeof held.since, 'number')
  } finally {
    await b.close()
  }
})

test('slots: the limit applies live (Settings save)', async () => {
  const b = await boot({ plugins: ['slots'] })
  try {
    b.kernel.configPath = path.join(b.home, 'harness.config.yaml')
    fs.writeFileSync(b.kernel.configPath, 'plugins: {}\n')
    const slots = b.kernel.services.get('slots').impl
    assert.equal((await slots.acquire('sandbox', 's1')).ok, true)
    const r = await b.api('PUT', '/config/plugins/slots', { values: { 'limits.sandbox': 1 } })
    assert.equal(r.status, 200, r.text)
    assert.equal(r.json.restartNeeded, false)
    const refused = await slots.acquire('sandbox', 's2')
    assert.equal(refused.ok, false)
    assert.equal(refused.limit, 1)
  } finally {
    await b.close()
  }
})
