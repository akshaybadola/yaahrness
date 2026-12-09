/**
 * Data folder names: a mount appears under `as`, else its sub-folder name, else the root's
 * configured name; the names checked on save are the names mounted.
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
