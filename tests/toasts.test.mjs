/**
 * Notification toasts: the global feed (`GET /stream`) carries a `notify` brief for notify
 * events (kernel routes.js `brief`), and the UI's toast model (ui-web toasts.js) turns exactly one
 * of the two copies notify logs into a toast.
 *
 * Example:
 *   REPO=$PWD node --test tests/toasts.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { boot, newSession, until } from './helpers.mjs'
import { brief } from '../kernel/routes.ts'
import { MAX_TOASTS, pushToast, shouldShow, toastFor } from '../plugins/ui-web/web/src/toasts.ts'

test('brief: only notify events, texts capped, qid and session kept', () => {
  assert.deepEqual(brief({ kind: 'user', payload: { content: 'x' } }), {})
  const b = brief({
    kind: 'notify',
    payload: {
      level: 'warn',
      title: 't'.repeat(500),
      text: 'x',
      session: 's9',
      data: { qid: 'q1' },
    },
  })
  assert.equal(b.notify.title.length, 200)
  assert.deepEqual(
    { ...b.notify, title: '' },
    {
      level: 'warn',
      title: '',
      text: 'x',
      session: 's9',
      qid: 'q1',
    },
  )
})

test('toastFor: one toast per notification; levels; questions stay', () => {
  const n = { level: 'warn', title: 'Stall', text: 'no epoch', session: 'inc' }
  assert.equal(toastFor({ session: 'notif', seq: 3, kind: 'notify', notify: n }), null)
  const t = toastFor({ session: 'inc', seq: 7, kind: 'notify', notify: n })
  assert.equal(t.id, 'inc:7')
  assert.equal(t.ttlMs, 10000)
  // no session named: the only copy is in the notifications session
  const solo = toastFor({ session: 'notif', seq: 4, kind: 'notify', notify: { title: 'Done' } })
  assert.equal(solo.level, 'info')
  assert.equal(solo.session, 'notif')
  const crit = toastFor({
    session: 'n',
    seq: 1,
    kind: 'notify',
    notify: { level: 'critical', title: 'x' },
  })
  assert.equal(crit.ttlMs, 0)
  const q = toastFor({ session: 'n', seq: 2, kind: 'notify', notify: { title: '?', qid: 'q' } })
  assert.equal(q.question, true)
  assert.equal(q.ttlMs, 0)
  assert.equal(toastFor({ session: 'n', seq: 5, kind: 'tool_call' }), null)
  assert.equal(
    toastFor({ session: 'n', seq: 6, kind: 'notify', notify: { level: 'odd', title: 'y' } }).level,
    'info',
  )
})

test('pushToast: no duplicates, capped', () => {
  let l = []
  for (let i = 0; i < MAX_TOASTS + 2; i++) {
    l = pushToast(l, { id: `s:${i}` })
  }
  assert.equal(l.length, MAX_TOASTS)
  assert.equal(l.at(-1).id, `s:${MAX_TOASTS + 1}`)
  assert.equal(pushToast(l, { id: l[0].id }), l)
})

test('global feed: notify events carry the brief', async () => {
  const b = await boot({ plugins: ['notify'] })
  const ctl = new AbortController()
  const pings = []
  try {
    const res = await b.fetch(`${b.base}/stream`, { signal: ctl.signal })
    const reader = res.body.getReader()
    const dec = new TextDecoder()
    let buf = ''
    ;(async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) {
            return
          }
          buf += dec.decode(value, { stream: true })
          let i
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, i)
            buf = buf.slice(i + 2)
            const data = block.split('\n').find((l) => l.startsWith('data:'))
            if (block.includes('event: session') && data) {
              pings.push(JSON.parse(data.slice(5)))
            }
          }
        }
      } catch {
        // aborted
      }
    })()
    const s = newSession(b, 'caller')
    const notify = b.kernel.services.get('notify').impl
    notify.send({ level: 'critical', title: 'NaN loss', text: 'run r1', session: s })
    await until(
      () => pings.filter((p) => p.kind === 'notify').length === 2,
      3000,
      'two notify pings',
    )
    const toasts = pings.map(toastFor).filter(Boolean)
    assert.equal(toasts.length, 1)
    assert.equal(toasts[0].session, s)
    assert.equal(toasts[0].title, 'NaN loss')
    // other kinds stay plain pings
    const plain = pings.find((p) => p.kind === 'session')
    assert.ok(!plain || !('notify' in plain))
  } finally {
    ctl.abort()
    await b.close()
  }
})

test('shouldShow: open, visible chat only for critical or when asked; elsewhere always', () => {
  const warn = { session: 's1', level: 'warn' }
  const crit = { session: 's1', level: 'critical' }
  assert.equal(shouldShow(warn, { activeId: 's1', visible: true }), false)
  assert.equal(shouldShow(warn, { activeId: 's1', visible: true, always: true }), true)
  assert.equal(shouldShow(crit, { activeId: 's1', visible: true }), true)
  assert.equal(shouldShow(warn, { activeId: 's1', visible: false }), true) // tab hidden
  assert.equal(shouldShow(warn, { activeId: 's2', visible: true }), true)
  assert.equal(shouldShow(null, { activeId: 's2', visible: true }), false)
})

test('toastFor: an unknown level is info, inherited names included', () => {
  for (const level of ['loud', 'constructor', 'toString']) {
    const t = toastFor({ session: 's', seq: 1, kind: 'notify', notify: { level, title: 'x' } })
    assert.equal(t.level, 'info', level)
    assert.equal(t.ttlMs, 6000, level)
  }
})
