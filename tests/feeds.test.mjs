/**
 * Feed sessions and notification cards: `meta.feed` on create and by `meta` events (kernel
 * log.js), `feed` in session lists and over the plugin protocol (`session.create {feed}`),
 * the notify plugin's session as a feed (new and older ones), notify `source`, the notify card
 * model (notify/ui/notice.ts), merged renderer blocks (ui-web events.js `merge`) and the
 * notify renderer replacing the banner.
 *
 * Example:
 *   REPO=$PWD node --test tests/feeds.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { boot, tmp } from './helpers.mjs'
import { SessionStore } from '../kernel/log.ts'
import { kernelMethods } from '../kernel/remote.ts'
import { fold } from '../plugins/ui-web/web/src/events.ts'
import { model } from '../plugins/notify/ui/notice.ts'

test('log: feed from the header or the newest meta event; listed', () => {
  const store = new SessionStore({ dir: tmp('feeds-') })
  const chat = store.create({ title: 'chat' })
  const feed = store.create({ title: 'events', meta: { feed: true } })
  assert.equal(chat.feed, false)
  assert.equal(feed.feed, true)
  chat.append('meta', { feed: true })
  assert.equal(chat.feed, true)
  chat.append('meta', { title: 'renamed' }) // a title change keeps the flag
  assert.equal(chat.feed, true)
  assert.equal(chat.title, 'renamed')
  feed.append('meta', { feed: false })
  const list = Object.fromEntries(store.list().map((s) => [s.id, s.feed]))
  assert.deepEqual(list, { [chat.id]: true, [feed.id]: false })
})

test('plugin protocol: session.create {feed: true}', () => {
  const store = new SessionStore({ dir: tmp('feeds-rpc-') })
  const k = { log: { create: (o) => store.create(o) } }
  const m = kernelMethods({ kernel: {}, resolve: () => ({ k }) })
  const a = m['session.create']({ title: 'Trainer events 2026-12-05', feed: true })
  const b = m['session.create']({ title: 'plain' })
  assert.equal(store.open(a.id).feed, true)
  assert.equal(store.open(b.id).feed, false)
})

test('notify: its session is a feed; an older one is marked once; source kept', async () => {
  const home = tmp('feeds-notify-')
  let b = await boot({ plugins: ['notify'], home })
  let sid
  try {
    const n = b.kernel.services.get('notify').impl
    sid = n.session()
    assert.equal(b.kernel.store.open(sid).feed, true)
    const p = n.send({ level: 'warn', title: 'x', source: 'train-ops', data: { rule: 'stall' } })
    assert.equal(p.source, 'train-ops')
    // simulate a session from before feeds: unmark it and forget the marker
    b.kernel.store.open(sid).append('meta', { feed: false })
    const stateFile = path.join(home, 'plugins', 'notify', 'state.json')
    const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    delete st.feedMarked
    fs.writeFileSync(stateFile, JSON.stringify(st))
  } finally {
    await b.close()
  }
  b = await boot({ plugins: ['notify'], home })
  try {
    const n = b.kernel.services.get('notify').impl
    assert.equal(n.session(), sid)
    assert.equal(b.kernel.store.open(sid).feed, true)
    // the user's later choice wins: not marked again
    b.kernel.store.open(sid).append('meta', { feed: false })
    n.session()
    assert.equal(b.kernel.store.open(sid).feed, false)
    const listed = (await b.api('GET', '/sessions')).json.sessions.find((s) => s.id === sid)
    assert.equal(listed.feed, false)
  } finally {
    await b.close()
  }
})

test('notice model: level, source, time, about, links', () => {
  const ev = {
    ts: Date.now() / 1000,
    session: 'notif',
    payload: {
      level: 'critical',
      title: 'nan_loss: vm1:r1',
      text: 'loss is NaN',
      source: 'train-ops',
      session: 'caller',
      data: { rule: 'nan_loss', vm: 'vm1', run_id: 'r1', incident: 'inc' },
    },
  }
  const m = model(ev, 'notif')
  assert.equal(m.level, 'critical')
  assert.equal(m.source, 'train-ops')
  assert.match(m.time, /^\d\d:\d\d:\d\d$/)
  assert.equal(m.about, 'vm vm1 · run r1') // the rule is already in the title
  assert.deepEqual(
    m.links.map((l) => l.session),
    ['inc', 'caller'],
  )
  // no link to the chat on screen
  assert.deepEqual(
    model(ev, 'inc').links.map((l) => l.session),
    ['caller'],
  )
  const plain = model({ payload: { title: 'agent', text: 'hi', level: 'odd' } })
  assert.equal(plain.level, 'info')
  assert.equal(plain.source, '')
  assert.deepEqual(plain.links, [])
})

test('fold: merge joins same-kind events with the same key; notify renderer replaces banner', () => {
  const card = { foldKey: (e) => e.payload.vm, mount() {} }
  const met = { foldKey: (e) => (e.payload.kind === 'metric' ? e.payload.run_id : undefined) }
  const ext = {
    renderers: {
      'x.vm': { mod: card, merge: true },
      'x.event': { mod: met, merge: true },
      notify: { mod: { mount() {} } },
      'notify.question': { mod: { mount() {} } },
    },
    attach: {},
  }
  const ev = [
    { seq: 1, kind: 'x.vm', payload: { vm: 'a', n: 1 } },
    { seq: 2, kind: 'x.vm', payload: { vm: 'b', n: 1 } },
    { seq: 3, kind: 'x.event', payload: { kind: 'metric', run_id: 'r', v: 1 } },
    { seq: 4, kind: 'x.event', payload: { kind: 'run_start', run_id: 'r' } },
    { seq: 5, kind: 'x.vm', payload: { vm: 'a', n: 2 } },
    { seq: 6, kind: 'x.event', payload: { kind: 'metric', run_id: 'r', v: 2 } },
    { seq: 7, kind: 'notify', payload: { title: 't' } },
    { seq: 8, kind: 'notify', payload: { title: 'q', data: { qid: 'q1' } } },
  ]
  const out = fold(ev, {}, ext)
  assert.deepEqual(
    out.map((m) => [m.kind, m.event.seq]),
    [
      ['x.vm', 2],
      ['x.event', 4], // no key: its own block
      ['x.vm', 5], // vm a moved to its newest position
      ['x.event', 6],
      ['notify', 7], // a card, not a banner; the question (8) has its own card elsewhere
    ],
  )
  const a = out.find((m) => m.kind === 'x.vm' && m.event.payload.vm === 'a')
  assert.deepEqual(
    a.related.map((e) => e.seq),
    [1, 5],
  )
  assert.equal(a.id, 'e1') // stable id: the block stays mounted
  assert.ok(!out.some((m) => m.role === 'banner'))
  // without merge every event is its own block
  const plain = fold(ev.slice(0, 5), {}, { renderers: { 'x.vm': { mod: card } }, attach: {} })
  assert.equal(plain.filter((m) => m.kind === 'x.vm').length, 3)
})
