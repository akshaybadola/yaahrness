/**
 * fs-attach plugin: path completion and attaching files from configured roots, confined by bwrap.
 * Checks the routes, hidden and denied files, symlinks out of a root, the size limit, the token,
 * the audit event, and that it refuses to start unconfined. fs-attach lives in the plugins repo:
 * EXTERNAL_PLUGINS names the folder(s) holding it (colon-separated). Skipped without it, or when
 * bwrap does not work.
 *
 * Example:
 *   REPO=$PWD EXTERNAL_PLUGINS=$HOME/src/harness-plugins node --test tests/fs-attach.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { boot, newSession, tmp, until } from './helpers.mjs'

let works = process.platform === 'linux'
try {
  execFileSync('bwrap', ['--ro-bind', '/', '/', '--unshare-all', 'true'], { stdio: 'ignore' })
  execFileSync('python3', ['--version'], { stdio: 'ignore' })
} catch {
  works = false
}
/** Folders from EXTERNAL_PLUGINS that hold the fs-attach plugin. */
const external = (process.env.EXTERNAL_PLUGINS || '')
  .split(':')
  .filter((d) => d && fs.existsSync(path.join(d, 'fs-attach', 'plugin.json')))
const t = {
  skip:
    (!works && 'bwrap or python3 missing / not usable here') ||
    (!external.length && 'fs-attach not found: set EXTERNAL_PLUGINS to the plugins repo'),
}

/** A root folder with a few files, a hidden file, a denied file and a symlink out of the root. */
function makeRoot() {
  const root = tmp('fsroot-')
  const outside = tmp('fsout-')
  fs.mkdirSync(path.join(root, 'papers'))
  fs.writeFileSync(path.join(root, 'papers', 'bert.pdf'), '%PDF-1.4 bert')
  fs.writeFileSync(path.join(root, 'papers', 'bart.txt'), 'bart')
  fs.writeFileSync(path.join(root, '.hidden'), 'h')
  fs.writeFileSync(path.join(root, '.env.local'), 'KEY=1')
  fs.writeFileSync(path.join(root, 'big.bin'), Buffer.alloc(2 << 20))
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret')
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'link.txt'))
  return { root, outside }
}

/** Boot with fs-attach serving `root` and wait for its routes. */
async function start(root, extra = {}) {
  const b = await boot({
    plugins: ['fs-attach'],
    pluginDirs: external,
    config: {
      plugins: {
        config: { 'fs-attach': { roots: [root], maxMB: 1, ...extra } },
        approvedMounts: { 'fs-attach': [{ path: root, mode: 'ro' }] },
      },
    },
  })
  // the callers' finally never sees `b` if this throws: close here, or the kernel keeps the file alive
  try {
    const e = b.kernel.plugins.get('fs-attach')
    assert.equal(e?.status, 'loaded', e?.error || 'fs-attach not found')
    await until(async () => (await b.api('GET', '/fs-attach/roots')).status === 200, 5000, 'routes')
  } catch (err) {
    await b.close()
    throw err
  }
  return b
}

/** GET /fs-attach/complete for a prefix; returns the candidate paths. */
async function complete(b, prefix) {
  const r = await b.api('GET', `/fs-attach/complete?prefix=${encodeURIComponent(prefix)}`)
  assert.equal(r.status, 200, r.text)
  return r.json.items.map((i) => i.path)
}

test('fs-attach: completion lists the root, hides dotfiles and denied names', t, async () => {
  const { root, outside } = makeRoot()
  const b = await start(root)
  try {
    assert.equal(b.kernel.plugins.get('fs-attach').manifest.confinement.mode, 'bwrap')
    assert.deepEqual(await complete(b, ''), [root + '/'])
    const top = await complete(b, root + '/')
    assert.deepEqual(top, [root + '/papers/', root + '/big.bin', root + '/link.txt'])
    assert.deepEqual(await complete(b, root + '/pa'), [root + '/papers/'])
    assert.deepEqual(await complete(b, root + '/papers/b'), [
      root + '/papers/bart.txt',
      root + '/papers/bert.pdf',
    ])
    // a leading dot shows hidden entries, but never denied ones
    assert.deepEqual(await complete(b, root + '/.'), [root + '/.hidden'])
    // outside every root: only roots that match what is typed
    assert.deepEqual(await complete(b, outside + '/'), [])
    assert.deepEqual(await complete(b, root.slice(0, -2)), [root + '/'])
    // GET routes of this plugin need the token
    const anon = await b.api('GET', '/fs-attach/complete?prefix=/', null, { token: '' })
    assert.notEqual(anon.status, 200)
  } finally {
    await b.close()
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(outside, { recursive: true, force: true })
  }
})

test('fs-attach: attach stores a blob and logs the attach; refuses what it should', t, async () => {
  const { root, outside } = makeRoot()
  const b = await start(root)
  try {
    const s = newSession(b)
    const file = path.join(root, 'papers', 'bert.pdf')
    const r = await b.api('POST', '/fs-attach/attach', { path: file, session: s })
    assert.equal(r.status, 200, r.text)
    const sha = crypto.createHash('sha256').update('%PDF-1.4 bert').digest('hex')
    assert.deepEqual(r.json, {
      blob: sha,
      name: 'bert.pdf',
      size: 13,
      mime: 'application/pdf',
      path: file,
    })
    assert.equal(b.kernel.blobs.getText(sha), '%PDF-1.4 bert')
    const ev = b.kernel.store
      .open(s)
      .readAll()
      .find((e) => e.kind === 'fs-attach.attached')
    assert.equal(ev.actor, 'user')
    assert.equal(ev.payload.blob, sha)

    /** POST /attach and return the error message (asserting a 400). */
    const refuse = async (p) => {
      const x = await b.api('POST', '/fs-attach/attach', { path: p })
      assert.equal(x.status, 400, `${p}: ${x.text}`)
      return x.json.error
    }
    assert.match(await refuse(path.join(outside, 'secret.txt')), /not inside an allowed folder/)
    // the symlink points outside the mounts: inside the sandbox its target does not exist
    assert.match(await refuse(path.join(root, 'link.txt')), /not inside|not a file/)
    assert.match(await refuse(path.join(root, '.env.local')), /never attach/)
    assert.match(await refuse(path.join(root, 'big.bin')), /limit is 1 MB/)
    assert.match(await refuse(path.join(root, 'papers')), /not a file/)
    assert.match(await refuse(path.join(root, 'papers', '..', '..', 'etc', 'passwd')), /not inside/)
    const anon = await b.api('POST', '/fs-attach/attach', { path: file }, { token: '' })
    assert.notEqual(anon.status, 200)
  } finally {
    await b.close()
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(outside, { recursive: true, force: true })
  }
})

test('fs-attach: roots the user has not approved are not reachable', t, async () => {
  const { root, outside } = makeRoot()
  const b = await boot({
    plugins: ['fs-attach'],
    pluginDirs: external,
    config: { plugins: { config: { 'fs-attach': { roots: [root] } } } },
  })
  try {
    assert.equal(b.kernel.plugins.get('fs-attach').status, 'loaded')
    await until(async () => (await b.api('GET', '/fs-attach/roots')).status === 200, 5000, 'routes')
    assert.deepEqual((await b.api('GET', '/fs-attach/roots')).json.roots, [])
    const r = await b.api('POST', '/fs-attach/attach', {
      path: path.join(root, 'papers', 'bert.pdf'),
    })
    assert.equal(r.status, 400)
  } finally {
    await b.close()
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(outside, { recursive: true, force: true })
  }
})

test('fs-attach: never runs unconfined', t, async () => {
  const { root, outside } = makeRoot()
  const b = await boot({
    plugins: ['fs-attach'],
    pluginDirs: external,
    config: {
      plugins: { confine: { mode: 'none' }, config: { 'fs-attach': { roots: [root] } } },
    },
  })
  try {
    const e = b.kernel.plugins.get('fs-attach')
    assert.equal(e.status, 'failed')
    assert.match(e.error, /requires confinement/)
  } finally {
    await b.close()
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(outside, { recursive: true, force: true })
  }
})
