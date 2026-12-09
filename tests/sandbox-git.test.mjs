/**
 * sandbox-git + sandbox-podman data folders against the podman stub (real git on the host): import
 * a host branch (shallow too), update it, export commits + uncommitted changes, apply as a new host
 * branch without touching the working tree, new repos, root confinement, read-only mounts.
 *
 * Example:
 *   REPO=$PWD node --test tests/sandbox-git.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { boot, newSession, events, allowAll } from './helpers.mjs'

const P = ['sandbox-podman', 'code-exec', 'sandbox-git']
/** Run git in a folder, returning trimmed stdout. */
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim()
/** Dispatch a tool call. */
const run = (b, s, name, args) =>
  b.kernel.tools.dispatch(s, { id: 'c' + Math.random().toString(36).slice(2, 7), name, args })
/** Run a shell command in the session's sandbox. */
const bash = async (b, s, command) => (await run(b, s, 'bash', { command })).content

/** A host root with repo `proj` (3 commits on main, a side branch) and a data folder. */
function hostFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sbxgit-root-'))
  const repo = path.join(root, 'proj')
  fs.mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'user.email', 'u@h')
  git(repo, 'config', 'user.name', 'u')
  for (const n of [1, 2, 3]) {
    fs.writeFileSync(path.join(repo, 'a.txt'), `v${n}\n`)
    git(repo, 'add', '-A')
    git(repo, 'commit', '-q', '-m', `c${n}`)
  }
  git(repo, 'branch', 'side')
  fs.writeFileSync(path.join(repo, '.git', 'hooks', 'post-checkout'), '#!/bin/sh\necho HOOK\n')
  const data = path.join(root, 'data', 'sandi')
  fs.mkdirSync(data, { recursive: true })
  fs.writeFileSync(path.join(data, 'x.csv'), 'a,b\n1,2\n')
  return { root, repo }
}

/** boot with both roots pointing at the fixture. */
async function bootWith(root) {
  const b = await boot({
    plugins: P,
    stub: true,
    config: {
      plugins: {
        config: {
          'sandbox-git': { roots: [{ name: 'src', path: root }] },
          'sandbox-podman': { mountRoots: [{ name: 'data', path: path.join(root, 'data') }] },
        },
      },
    },
  })
  allowAll(b)
  return b
}

test('sandbox-git: import → work → export → apply as a new branch; update; confinement', async () => {
  const { root, repo } = hostFixture()
  const b = await bootWith(root)
  try {
    const s = newSession(b)
    const imp = await b.api('POST', `/sandbox-git/sessions/${s}/import`, {
      root: 'src',
      path: 'proj',
    })
    assert.equal(imp.status, 200, imp.text)
    assert.equal(imp.json.branch, 'main')
    assert.equal(imp.json.base, git(repo, 'rev-parse', 'main'))
    assert.equal(events(b, s, 'sandbox-git.repo').at(-1).payload.name, 'proj')
    // only that branch, no remote, no host hooks, a working tree
    assert.match(
      await bash(
        b,
        s,
        'cd proj && cat a.txt && git branch -a && git remote -v | wc -l && ls .git/hooks 2>/dev/null | wc -l',
      ),
      /v3[\s\S]*main[\s\S]*remotes\/host\/main\s+0\s+0/,
    )
    assert.doesNotMatch(await bash(b, s, 'cd proj && git branch -a'), /side/)

    // nothing changed yet
    assert.match((await run(b, s, 'repo_export', { name: 'proj' })).content, /nothing to export/)

    // agent commits once and leaves an uncommitted change
    await bash(b, s, 'cd proj && echo v4 > a.txt && git commit -qam c4 && echo new > b.txt')
    const ex = await run(b, s, 'repo_export', { name: 'proj' })
    assert.ok(ex.ok, ex.content)
    const e = events(b, s, 'sandbox-git.export').at(-1)
    assert.equal(e.payload.commits.length, 2)
    assert.equal(e.payload.uncommitted, true)
    assert.match(b.kernel.blobs.getText(e.payload.patch), /\+new/)
    // working tree untouched by the export
    assert.match(
      await bash(b, s, 'cd proj && git status --porcelain && git log --oneline | wc -l'),
      /\?\? b\.txt\s+4/,
    )

    // apply: a new branch on the host, checkout and working tree unchanged
    fs.writeFileSync(path.join(repo, 'local.txt'), 'mine')
    const ap = await b.api('POST', `/sandbox-git/sessions/${s}/apply`, { seq: e.seq })
    assert.equal(ap.status, 200, ap.text)
    assert.equal(git(repo, 'symbolic-ref', '--short', 'HEAD'), 'main')
    assert.equal(git(repo, 'show', `${ap.json.branch}:b.txt`), 'new')
    assert.equal(git(repo, 'rev-list', '--count', `main..${ap.json.branch}`), '2')
    assert.ok(fs.existsSync(path.join(repo, 'local.txt')))
    assert.equal(
      (await b.api('POST', `/sandbox-git/sessions/${s}/apply`, { seq: e.seq })).status,
      400,
    ) // branch exists
    assert.equal(events(b, s, 'sandbox-git.applied').at(-1).payload.head, ap.json.head)
    assert.equal(
      (await b.api('POST', `/sandbox-git/sessions/${s}/apply`, { seq: e.seq }, { token: 'bad' }))
        .status,
      403,
    )

    // host moves on: importing again fetches into refs/remotes/host/main
    fs.writeFileSync(path.join(repo, 'c.txt'), 'host')
    git(repo, 'add', 'c.txt')
    git(repo, 'commit', '-q', '-m', 'host c5')
    const up = await b.api('POST', `/sandbox-git/sessions/${s}/import`, {
      root: 'src',
      path: 'proj',
    })
    assert.equal(up.status, 200, up.text)
    assert.equal(up.json.update, true)
    assert.match(await bash(b, s, 'cd proj && git log --oneline -1 host/main'), /host c5/)

    // confinement
    for (const bad of [
      { root: 'src', path: '../' },
      { root: 'nope', path: 'proj' },
      { root: 'src', path: '/etc' },
      { root: 'src', path: 'data' }, // not a repo
    ]) {
      assert.equal(
        (await b.api('POST', `/sandbox-git/sessions/${s}/import`, bad)).status,
        400,
        JSON.stringify(bad),
      )
    }
    fs.symlinkSync('/', path.join(root, 'escape'))
    assert.match(
      (await b.api('POST', `/sandbox-git/sessions/${s}/import`, { root: 'src', path: 'escape' }))
        .json.error,
      /leaves its root/,
    )
  } finally {
    await b.close()
  }
})

test('sandbox-git: shallow import; a repo made in the sandbox applies only to a new folder', async () => {
  const { root, repo } = hostFixture()
  const b = await bootWith(root)
  try {
    const s = newSession(b)
    const imp = await b.api('POST', `/sandbox-git/sessions/${s}/import`, {
      root: 'src',
      path: 'proj',
      name: 'p1',
      branch: 'side',
      depth: 1,
    })
    assert.equal(imp.status, 200, imp.text)
    assert.match(
      await bash(
        b,
        s,
        'cd p1 && git log --oneline | wc -l && git rev-parse --is-shallow-repository',
      ),
      /1\s+true/,
    )
    await bash(b, s, 'cd p1 && echo s > s.txt && git add s.txt && git commit -qm s1')
    const ex = await run(b, s, 'repo_export', { name: 'p1' })
    assert.ok(ex.ok, ex.content)
    const seq = events(b, s, 'sandbox-git.export').at(-1).seq
    // the same export written by another plugin (origin stamped by the kernel) is not applied
    const real = events(b, s, 'sandbox-git.export').at(-1)
    const forged = b.kernel.store
      .open(s)
      .append('sandbox-git.export', real.payload, { actor: 'user', origin: 'other-plugin' })
    const fa = await b.api('POST', `/sandbox-git/sessions/${s}/apply`, { seq: forged.seq })
    assert.equal(fa.status, 400)
    assert.match(fa.json.error, /no sandbox-git.export event/)
    const ap = await b.api('POST', `/sandbox-git/sessions/${s}/apply`, { seq })
    assert.equal(ap.status, 200, ap.text)
    assert.equal(git(repo, 'log', '-1', '--format=%s', ap.json.branch), 's1')

    await bash(
      b,
      s,
      'mkdir fresh && cd fresh && git init -q && echo hi > h.txt && git add . && git commit -qm init',
    )
    await run(b, s, 'repo_export', { name: 'fresh' })
    const fseq = events(b, s, 'sandbox-git.export').at(-1).seq
    assert.match(
      (await b.api('POST', `/sandbox-git/sessions/${s}/apply`, { seq: fseq })).json.error,
      /choose a root/,
    )
    assert.match(
      (
        await b.api('POST', `/sandbox-git/sessions/${s}/apply`, {
          seq: fseq,
          root: 'src',
          path: 'proj',
        })
      ).json.error,
      /exists/,
    )
    const nw = await b.api('POST', `/sandbox-git/sessions/${s}/apply`, {
      seq: fseq,
      root: 'src',
      path: 'fresh',
    })
    assert.equal(nw.status, 200, nw.text)
    assert.equal(fs.readFileSync(path.join(root, 'fresh', 'h.txt'), 'utf8'), 'hi\n')
  } finally {
    await b.close()
  }
})

test('sandbox-podman: read-only data folders per session, restart on change, confinement', async () => {
  const { root } = hostFixture()
  const b = await bootWith(root)
  try {
    const s = newSession(b)
    const other = newSession(b)
    await bash(b, s, 'echo keep > k.txt')
    const post = (payload) =>
      b.api('POST', `/sessions/${s}/events`, { kind: 'sandbox-podman.mounts', payload })
    assert.equal((await post({ mounts: [{ root: 'data', path: '../' }] })).status, 400)
    assert.equal((await post({ mounts: [{ root: 'other', path: 'x' }] })).status, 400)
    assert.equal((await post({ mounts: [{ root: 'data', path: 'sandi' }] })).status, 200)
    assert.match(await bash(b, s, 'cat /data/sandi/x.csv && cat k.txt'), /a,b[\s\S]*keep/)
    const runs = b.stubArgv().filter((a) => a[0] === 'run' && a.join(' ').includes(`chatsbx-${s}`))
    assert.equal(runs.length, 2) // restarted once for the mount
    assert.ok(runs[1].some((a) => /^--volume=.*sandi:\/data\/sandi:ro$/.test(a)))
    assert.ok(runs[1].includes('--security-opt=label=disable'))
    const m = await b.api('GET', `/sandbox-podman/sessions/${s}/mounts`)
    assert.deepEqual(
      m.json.mounts.map((x) => [x.as, x.ok]),
      [['sandi', true]],
    )
    assert.deepEqual((await b.api('GET', '/sandbox-podman/roots/data')).json.dirs, ['sandi'])
    // ?path= descends (it was read from the URLSearchParams as a property: always the top level)
    fs.mkdirSync(path.join(root, 'data', 'sandi', 'deeper'))
    const sub = await b.api('GET', '/sandbox-podman/roots/data?path=sandi')
    assert.deepEqual([sub.json.path, sub.json.dirs], ['sandi', ['deeper']])
    assert.equal((await b.api('GET', '/sandbox-podman/roots/data?path=..')).status, 400)
    const sys = await b.kernel.collectContext(s, { tools: true })
    assert.ok(sys.some((c) => /\/data\/sandi/.test(c.text)))
    // another session has none
    await bash(b, other, 'true')
    const orun = b
      .stubArgv()
      .filter((a) => a[0] === 'run' && a.join(' ').includes(`chatsbx-${other}`))
    assert.ok(!orun[0].some((a) => a.includes(':/data/')))
    // same mounts: no further restart
    await bash(b, s, 'true')
    assert.equal(
      b.stubArgv().filter((a) => a[0] === 'run' && a.join(' ').includes(`chatsbx-${s}`)).length,
      2,
    )
  } finally {
    await b.close()
  }
})
