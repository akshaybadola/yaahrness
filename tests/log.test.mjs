/**
 * Session log tests: append-only JSONL, sequence numbers, reload, forks, torn last line and blobs.
 *
 * Example:
 *   REPO=$PWD node --test tests/log.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { SessionStore, Blobs } from '../kernel/log.ts'
import { tmp } from './helpers.mjs'

test('append-only jsonl, seq, parent, reload', () => {
  const dir = tmp()
  const st = new SessionStore({ dir })
  const s = st.create({ title: 'a' })
  const e1 = s.append('user', { text: 'hi' }, { actor: 'user' })
  const e2 = s.append('assistant', { text: 'yo' })
  assert.equal(e2.seq, e1.seq + 1)
  assert.equal(e2.parent, e1.seq)
  const st2 = new SessionStore({ dir })
  assert.deepEqual(
    st2
      .open(s.id)
      .read()
      .map((e) => e.kind),
    ['session', 'user', 'assistant'],
  )
  assert.equal(st2.list()[0].title, 'a')
})

test('torn last line is ignored; later appends still work', () => {
  const dir = tmp()
  const st = new SessionStore({ dir })
  const s = st.create({ title: 't' })
  s.append('user', { text: 'x' })
  fs.appendFileSync(path.join(dir, `${s.id}.jsonl`), '{"seq":99,"kind":"us')
  const s2 = new SessionStore({ dir }).open(s.id)
  assert.equal(s2.read().length, 2)
  s2.append('user', { text: 'y' })
  assert.deepEqual(
    new SessionStore({ dir })
      .open(s.id)
      .read()
      .map((e) => e.payload.text)
      .filter(Boolean),
    ['t', 'x', 'y'].slice(1),
  )
})

test('fork shares the prefix and diverges', () => {
  const st = new SessionStore({ dir: tmp() })
  const p = st.create({ title: 'p' })
  const a = p.append('user', { text: '1' }),
    b = p.append('assistant', { text: '2' })
  p.append('user', { text: '3' })
  const f = st.fork(p.id, b.seq, { title: 'f' })
  f.append('user', { text: 'alt' })
  assert.deepEqual(
    f
      .readAll()
      .map((e) => e.payload.text)
      .filter(Boolean),
    ['1', '2', 'alt'],
  )
  assert.deepEqual(
    p
      .readAll()
      .map((e) => e.payload.text)
      .filter(Boolean),
    ['1', '2', '3'],
  )
  assert.ok(a.seq < b.seq)
})

test('blobs are content addressed; data urls round trip; bad sha rejected', () => {
  const b = new Blobs(tmp())
  const sha = b.put('hello')
  assert.equal(sha, b.put('hello'))
  assert.equal(b.get(sha).toString(), 'hello')
  const ref = b.putDataUrl('data:image/png;base64,iVBORw0KGgo=')
  assert.match(b.getDataUrl(ref), /^data:image\/png;base64,/)
  assert.throws(() => b.get('../../etc/passwd'))
})

test('Blobs.put writes 0600 through a unique temporary file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blobs-'))
  const b = new Blobs(dir)
  fs.writeFileSync(path.join(dir, 'x.tmp'), 'stale') // the old fixed tmp name is not used
  const sha = b.put('hello')
  assert.equal(fs.statSync(b.path(sha)).mode & 0o777, 0o600)
  assert.deepEqual(
    fs.readdirSync(dir).filter((f) => f.startsWith('.put-')),
    [],
  )
  fs.rmSync(dir, { recursive: true, force: true })
})
