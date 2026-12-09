/**
 * sandbox-files: patch parsing/applying and access rules (pure), and the tools end to end on the
 * in-memory fake sandbox (access policy, approvals, all-or-nothing patches, undo, CRLF, search).
 *
 * Example:
 *   REPO=$PWD node --test tests/sandbox-files.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { boot, newSession, events } from './helpers.mjs'
import { applyEdits, applyHunks, parsePatch, PatchError } from '../plugins/sandbox-files/patch.ts'
import { Access, globMatcher, normalizePath } from '../plugins/sandbox-files/access.ts'

const SRC = 'def f(x):\n    return x\n\n\ndef g(y):\n    return y\n'

test('applyEdits: exact, unique, replace_all, tolerant fallback, helpful errors', () => {
  assert.equal(
    applyEdits(SRC, [{ old_string: 'return x', new_string: 'return 2 * x' }]).text.split('\n')[1],
    '    return 2 * x',
  )
  assert.throws(() => applyEdits('a a', [{ old_string: 'a', new_string: 'b' }]), /occurs 2 times/)
  assert.equal(
    applyEdits('a a', [{ old_string: 'a', new_string: 'b', replace_all: true }]).text,
    'b b',
  )
  // model dropped the indentation: matched ignoring it, new lines re-indented
  const r = applyEdits(SRC, [
    { old_string: 'def g(y):\nreturn y', new_string: 'def g(y):\nreturn -y' },
  ])
  assert.match(r.text, /\n {4}return -y\n/)
  assert.match(r.notes[0], /indentation ignored/)
  assert.throws(() => applyEdits(SRC, [{ old_string: 'return  zz', new_string: 'q' }]), PatchError)
  try {
    applyEdits(SRC, [{ old_string: 'def gg(y):', new_string: 'q' }])
  } catch (e) {
    assert.match(e.message, /Closest line is 5/)
  }
  // all or nothing: second edit fails -> throws, caller keeps the original
  assert.throws(() =>
    applyEdits(SRC, [
      { old_string: 'x', new_string: 'z', replace_all: true },
      { old_string: 'nope', new_string: '' },
    ]),
  )
})

test('parsePatch + applyHunks: wrong line numbers, @@ without numbers, create/delete, blank context', () => {
  const p = `diff --git a/m.py b/m.py
--- a/m.py
+++ b/m.py
@@ -40,2 +40,2 @@
 def g(y):
-    return y
+    return y + 1
`
  const [f] = parsePatch(p)
  assert.equal(f.path, 'm.py')
  assert.equal(applyHunks(SRC, f.hunks).text, SRC.replace('return y', 'return y + 1'))
  const noNums = parsePatch(
    '--- a/m.py\n+++ b/m.py\n@@ @@\n def f(x):\n-    return x\n+    return 0\n',
  )
  assert.match(applyHunks(SRC, noNums[0].hunks).text, /return 0/)
  const blank = parsePatch(
    '--- a/m.py\n+++ b/m.py\n@@ -2,4 +2,5 @@\n     return x\n\n\n+# sep\n def g(y):\n',
  )
  assert.match(applyHunks(SRC, blank[0].hunks).text, /\n\n\n# sep\ndef g/)
  const ambiguous = parsePatch('--- a/x\n+++ b/x\n@@ @@\n-a\n+b\n')
  assert.throws(() => applyHunks('a\na\n', ambiguous[0].hunks), /matches 2 places/)
  const multi = parsePatch(
    '--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1,2 @@\n+one\n+two\n--- a/old.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n',
  )
  assert.deepEqual(
    multi.map((x) => [x.path, x.op]),
    [
      ['new.txt', 'create'],
      ['old.txt', 'delete'],
    ],
  )
  assert.throws(() => parsePatch('just text'), /no file headers/)
  assert.throws(() => parsePatch('--- a/x\n+++ b/y\n@@ @@\n-a\n+b\n'), /renames/)
})

test('parsePatch: SEARCH/REPLACE blocks', () => {
  const files = parsePatch(`m.py
<<<<<<< SEARCH
def f(x):
    return x
=======
def f(x):
    return x * 3
>>>>>>> REPLACE

\`\`\`
new.py
<<<<<<< SEARCH
=======
print("hi")
>>>>>>> REPLACE
\`\`\`
`)
  assert.deepEqual(
    files.map((x) => [x.path, x.op]),
    [
      ['m.py', 'modify'],
      ['new.py', 'create'],
    ],
  )
  assert.match(applyEdits(SRC, files[0].edits).text, /return x \* 3/)
  assert.equal(files[1].content, 'print("hi")\n')
})

test('access rules: last match wins, basename globs, approve, path normalization', () => {
  const a = new Access({
    default: 'rw',
    rules: [
      { path: '.git/**', access: 'r' },
      { path: '*.pem', access: 'none' },
      { path: 'configs/', access: 'rw', approve: true },
      { path: 'configs/public.yaml', access: 'r' },
    ],
  })
  assert.deepEqual(a.check('src/a.py', 'w'), { ok: true, approve: false })
  assert.match(a.check('.git/HEAD', 'w').reason, /read-only/)
  assert.equal(a.check('.git/HEAD', 'r').ok, true)
  assert.match(a.check('deep/k/key.pem', 'r').reason, /not accessible/)
  assert.deepEqual(a.check('configs/x/train.yaml', 'w'), { ok: true, approve: true })
  assert.equal(a.check('configs/public.yaml', 'w').ok, false)
  assert.equal(new Access({ default: 'r' }).check('x', 'w').ok, false)
  assert.ok(globMatcher('**/*.py').test('a.py') && globMatcher('**/*.py').test('a/b/c.py'))
  assert.ok(globMatcher('src/').test('src/a/b') && !globMatcher('src/').test('srcx/a'))
  assert.ok(globMatcher('*.pem').test('k/x.pem') && !globMatcher('/*.pem').test('k/x.pem'))
  assert.ok(globMatcher('a?c').test('abc') && !globMatcher('a?c').test('a/c'))
  assert.ok(globMatcher('a*.(x)+').test('ab.(x)+'), 'regex metacharacters are literal')
  // globs come from the model too: no exponential backtracking (a RegExp took seconds per path)
  const t0 = Date.now()
  for (const g of ['*'.repeat(40) + 'x', Array(30).fill('**').join('/') + '/x']) {
    for (let i = 0; i < 200; i++) {
      assert.equal(globMatcher(g).test('a/'.repeat(25) + 'a'.repeat(40)), false)
    }
  }
  assert.ok(Date.now() - t0 < 2000, `slow glob matching: ${Date.now() - t0} ms`)
  assert.throws(() => globMatcher('*'.repeat(1001)), /longer than/)
  assert.equal(normalizePath('/work/a/../b.txt', '/work'), 'b.txt')
  assert.equal(normalizePath('./x/', '/work'), 'x')
  assert.throws(() => normalizePath('../etc/passwd'), /outside/)
  assert.throws(() => normalizePath('/etc/passwd', '/work'), /outside/)
  assert.throws(() => new Access({ rules: [{ path: 'x', access: 'write' }] }), /bad rule/)
  for (const access of ['toString', 'constructor', '__proto__']) {
    assert.throws(() => new Access({ rules: [{ path: 'x', access }] }), /bad rule/)
  }
  assert.throws(() => new Access({ default: 'valueOf' }), /default access/)
})

/** Boot the fake sandbox with sandbox-files and the given config. */
async function setup(config) {
  const b = await boot({
    plugins: ['sandbox-fake', 'sandbox-files'],
    config: { plugins: { config: { 'sandbox-files': config } } },
  })
  assert.equal(
    b.kernel.plugins.get('sandbox-files').status,
    'loaded',
    b.kernel.plugins.get('sandbox-files').error,
  )
  // allow ACT like "auto" mode, but keep the plugin's own policy in the chain
  b.kernel.tools.policies.push({
    id: 'test-allow',
    owner: 'test',
    check: () => ({ allow: 'test' }),
  })
  const s = newSession(b)
  const sb = b.kernel.services.get('sandbox').impl
  let n = 0
  /** Dispatch one tool call. */
  const call = (name, args) => b.kernel.tools.dispatch(s, { id: `c${++n}`, name, args })
  /** File content in the fake sandbox. */
  const file = async (p) => (await sb.readFile(s, p)).data.toString()
  return { b, s, sb, call, file }
}

test('tools: read ranges, edit, patch (all or nothing), write, move, delete, undo', async () => {
  const { b, s, sb, call, file } = await setup({})
  try {
    await sb.writeFile(s, 'm.py', SRC)
    let r = await call('fs_read', { path: 'm.py', start: 5, end: 6 })
    assert.equal(r.content, 'm.py lines 5-6 of 6\n5│def g(y):\n6│    return y')
    r = await call('fs_read', { path: '/ws/m.py', start: -1 })
    assert.match(r.content, /lines 6-6 of 6/)
    assert.match((await call('fs_read', { path: '../x' })).content, /outside/)

    r = await call('fs_edit', { path: 'm.py', old_string: 'return x', new_string: 'return x + 1' })
    assert.equal(r.ok, true, r.content)
    assert.match(r.content, /edited m.py: 1 change\(s\), \+1 -1/)
    assert.match(r.content, /\+ {4}return x \+ 1/)

    // a patch touching two files where the second hunk fails changes nothing
    const bad =
      '--- a/m.py\n+++ b/m.py\n@@ @@\n-    return y\n+    return 0\n--- a/m.py2\n+++ b/m.py2\n@@ @@\n-x\n+y\n'
    r = await call('fs_patch', { patch: bad })
    assert.equal(r.ok, false)
    assert.match(r.content, /m.py2 does not exist[\s\S]*Nothing was changed/)
    assert.match(await file('m.py'), /return y\n/)

    r = await call('fs_patch', {
      patch:
        '--- a/m.py\n+++ b/m.py\n@@ -6 +6 @@\n-    return y\n+    return 0\n--- /dev/null\n+++ b/pkg/new.py\n@@ -0,0 +1 @@\n+X = 1\n',
    })
    assert.equal(r.ok, true, r.content)
    assert.match(await file('m.py'), /return 0/)
    assert.equal(await file('pkg/new.py'), 'X = 1\n')

    r = await call('fs_move', { from: 'pkg/new.py', to: 'pkg/renamed.py' })
    assert.equal(r.ok, true, r.content)
    await assert.rejects(sb.readFile(s, 'pkg/new.py'))
    r = await call('fs_delete', { path: 'pkg/renamed.py' })
    assert.equal(r.ok, true)

    // undo walks back: delete, then move (2 changes), then the patch
    assert.match((await call('fs_undo', {})).content, /restored pkg\/renamed.py/)
    assert.match((await call('fs_undo', {})).content, /restored pkg\/new.py/)
    assert.match((await call('fs_undo', {})).content, /undid creation of pkg\/renamed.py/)
    assert.equal(await file('pkg/new.py'), 'X = 1\n')
    assert.match((await call('fs_undo', { path: 'm.py' })).content, /restored m.py/)
    assert.match(await file('m.py'), /return y\n/)

    // edited behind the tools' back: undo refuses unless forced
    await sb.writeFile(s, 'm.py', 'changed by bash\n')
    assert.match((await call('fs_undo', { path: 'm.py' })).content, /changed after that edit/)
    assert.equal((await call('fs_undo', { path: 'm.py', force: true })).ok, true)
    assert.equal(await file('m.py'), SRC)

    r = await call('fs_write', { path: 'notes/a.md', content: '# hi\n' })
    assert.match(r.content, /created notes\/a.md \(1 lines/)
    assert.ok(events(b, s, 'sandbox-files.change').length === 7)
  } finally {
    await b.close()
  }
})

test('tools: CRLF files keep their line endings; binary files are refused', async () => {
  const { b, s, sb, call, file } = await setup({})
  try {
    await sb.writeFile(s, 'w.txt', 'one\r\ntwo\r\n')
    const r = await call('fs_edit', { path: 'w.txt', old_string: 'two', new_string: 'TWO' })
    assert.equal(r.ok, true, r.content)
    assert.equal(await file('w.txt'), 'one\r\nTWO\r\n')
    await sb.writeFile(s, 'b.bin', Buffer.from([1, 0, 2]))
    assert.match((await call('fs_read', { path: 'b.bin' })).content, /binary/)
  } finally {
    await b.close()
  }
})

test('access: config rules deny in the policy, hide from list/search, approve asks a human, UI can add rules', async () => {
  const { b, s, sb, call } = await setup({
    rules: [
      { path: 'secret/**', access: 'none' },
      { path: 'data/**', access: 'r' },
      { path: 'configs/**', access: 'rw', approve: true },
    ],
  })
  try {
    await sb.writeFile(s, 'secret/k.txt', 'TOKEN=abc\n')
    await sb.writeFile(s, 'data/d.csv', 'a,b\nTOKEN,1\n')
    await sb.writeFile(s, 'configs/c.yaml', 'lr: 1\n')
    await sb.writeFile(s, 'src/a.py', 'print(1)\n')

    let r = await call('fs_read', { path: 'secret/k.txt' })
    assert.match(r.content, /Denied by policy "sandbox-files": secret\/k.txt is not accessible/)
    r = await call('fs_edit', { path: 'data/d.csv', old_string: 'a', new_string: 'b' })
    assert.match(r.content, /read-only/)
    r = await call('fs_patch', { patch: '--- a/data/d.csv\n+++ b/data/d.csv\n@@ @@\n-a,b\n+x\n' })
    assert.match(r.content, /read-only/, 'patch paths are checked before running')

    const list = (await call('fs_list', {})).content
    assert.doesNotMatch(list, /secret/)
    assert.match(list, /data\/d.csv {2}\d+ {2}\(read-only\)/)
    const found = await call('fs_search', { pattern: 'TOKEN' }) // fake sandbox has no grep: fallback path
    assert.equal(found.ok, true, found.content)
    assert.match(found.content, /data\/d.csv:2: TOKEN,1/)
    assert.doesNotMatch(found.content, /secret/)
    const lower = await call('fs_search', { pattern: 'token', ignore_case: true })
    assert.match(lower.content, /data\/d.csv:2: TOKEN,1/)
    // a regex never runs in the kernel (catastrophic backtracking there would stall everything)
    const rx = await call('fs_search', { pattern: '(?:a+)+b', regex: true })
    assert.equal(rx.ok, false)
    assert.match(rx.content, /regex search failed in the sandbox/)

    // approve: the call waits for a human; deny it
    const pending = call('fs_edit', {
      path: 'configs/c.yaml',
      old_string: 'lr: 1',
      new_string: 'lr: 2',
    })
    let req
    for (let i = 0; i < 50 && !req; i++) {
      await new Promise((ok) => setTimeout(ok, 20))
      req = events(b, s, 'approval_request')[0]
    }
    assert.match(req.payload.reason, /protected path: configs\/c.yaml/)
    await b.api('POST', `/approvals/${req.payload.call_id}`, { session: s, granted: false })
    r = await pending
    assert.equal(r.ok, false)
    assert.equal((await sb.readFile(s, 'configs/c.yaml')).data.toString(), 'lr: 1\n')

    // the user tightens the rules for this session from a UI
    const u = await b.api('POST', `/sessions/${s}/events`, {
      kind: 'sandbox-files.rules',
      payload: { rules: [{ path: 'src/**', access: 'r' }] },
    })
    assert.equal(u.status, 200)
    assert.match((await call('fs_write', { path: 'src/a.py', content: 'x' })).content, /read-only/)
    const bad = await b.api('POST', `/sessions/${s}/events`, {
      kind: 'sandbox-files.rules',
      payload: { rules: [{ path: 'x', access: 'all' }] },
    })
    assert.equal(bad.status, 400)
    assert.match((await call('fs_rules', {})).content, /"src\/\*\*"/)
  } finally {
    await b.close()
  }
})
