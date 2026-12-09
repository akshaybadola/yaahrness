/**
 * Data folder names: a mount appears under `as`, else its sub-folder name, else the root's
 * configured name; the names checked on save are the names mounted. A root may hold the harness
 * data dir or the config file (a root `~`): those folders are never mounted.
 *
 * Example:
 *   REPO=$PWD node --test tests/mounts.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  checkPayload,
  mountName,
  parseRoots,
  resolveMount,
} from '../plugins/sandbox-podman/mounts.ts'
import { refusedFolder } from '../sdk/roots.ts'
import { tmp } from './helpers.mjs'

test('mounts: whole roots appear under the root name, not the host folder name', async () => {
  const base = tmp('mounts-')
  for (const d of ['a/data', 'b/data', 'b/data/extracted_features']) {
    fs.mkdirSync(path.join(base, d), { recursive: true })
  }
  const roots = parseRoots([
    { name: 'data', path: path.join(base, 'a/data') },
    { name: 'data_alt', path: path.join(base, 'b/data') },
  ])
  const mounts = [
    { root: 'data', path: '' },
    { root: 'data_alt', path: '' },
    { root: 'data_alt', path: 'extracted_features' },
  ]
  checkPayload(roots, { mounts })
  const names = []
  for (const m of mounts) {
    names.push((await resolveMount(roots, m)).as)
  }
  assert.deepEqual(names, ['data', 'data_alt', 'extracted_features'])
  assert.equal(mountName({ root: 'data', path: 'x', as: 'y' }), 'y')
  // the resolved names sent back by the panel still pass
  checkPayload(roots, { mounts: mounts.map((m, i) => ({ ...m, as: names[i] })) })
})

test('mounts: names "." and ".." are refused (they would cover the mount folder or its parent)', () => {
  const base = tmp('mounts-')
  const roots = parseRoots({ data: base })
  for (const m of [
    { root: 'data', path: '', as: '..' },
    { root: 'data', path: '', as: '.' },
    { root: 'data', path: '.' },
    { root: 'data', path: 'x/.' },
  ]) {
    assert.throws(() => checkPayload(roots, { mounts: [m] }), /cannot be named/, JSON.stringify(m))
  }
  checkPayload(roots, { mounts: [{ root: 'data', path: '.', as: 'whole' }] })
})

test('refusedFolder: the data dir, anything holding it, and the config file; not the own data dir', () => {
  const base = fs.realpathSync(tmp('refuse-'))
  const home = path.join(base, 'proj/harness-data')
  const config = path.join(base, 'proj/harness.config.yaml')
  fs.mkdirSync(path.join(home, 'plugins/p'), { recursive: true })
  fs.mkdirSync(path.join(base, 'other'), { recursive: true })
  fs.writeFileSync(config, '{}')
  fs.symlinkSync(home, path.join(base, 'other/link'))
  const where = { home, configPath: config }
  assert.equal(refusedFolder('/', where), 'it contains the harness data dir')
  assert.equal(refusedFolder(base, where), 'it contains the harness data dir')
  assert.equal(
    refusedFolder(path.join(home, 'plugins'), where),
    'it is inside the harness data dir',
  )
  assert.equal(
    refusedFolder(path.join(base, 'other/link'), where),
    'it contains the harness data dir',
  )
  assert.equal(refusedFolder(path.join(base, 'other'), where), null)
  assert.equal(
    refusedFolder(path.join(base, 'proj'), {
      home: path.join(base, 'elsewhere'),
      configPath: config,
    }),
    'it contains the config file (API keys)',
  )
  assert.equal(
    refusedFolder(path.join(home, 'plugins/p'), {
      ...where,
      dataDir: path.join(home, 'plugins/p'),
    }),
    null,
    "a plugin's own data dir",
  )
})

test('mounts: a root holding the data dir hands out its other folders, never the data dir', async () => {
  const base = fs.realpathSync(tmp('mount-home-'))
  const home = path.join(base, 'harness/harness-data')
  for (const d of ['harness/harness-data/sessions', 'data/set1']) {
    fs.mkdirSync(path.join(base, d), { recursive: true })
  }
  fs.symlinkSync(home, path.join(base, 'data/sneaky'))
  const roots = parseRoots([{ name: 'home', path: base }])
  /** The refusal sandbox-podman applies. */
  const refused = (host) => refusedFolder(host, { home, configPath: null })
  const ok = await resolveMount(roots, { root: 'home', path: 'data/set1' }, refused)
  assert.equal(ok.host, path.join(base, 'data/set1'))
  for (const [p, why] of [
    ['', 'home:. cannot be mounted: it contains the harness data dir'],
    ['harness', 'home:harness cannot be mounted: it contains the harness data dir'],
    ['harness/harness-data/sessions', 'cannot be mounted: it is inside the harness data dir'],
    ['data/sneaky', 'home:data/sneaky cannot be mounted: it contains the harness data dir'],
  ]) {
    await assert.rejects(resolveMount(roots, { root: 'home', path: p }, refused), (e) =>
      e.message.includes(why),
    )
  }
  // without the check (old callers) nothing changes
  assert.equal((await resolveMount(roots, { root: 'home', path: '' })).as, 'home')
})
