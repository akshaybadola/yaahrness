/**
 * ui-web: one shared global-stream connection per page (browsers allow 6 per host on HTTP/1.1).
 *
 * Example:
 *   node --test tests/ui-stream.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'

test('onGlobal shares one EventSource, fans out, closes with the last listener', async () => {
  const made = []
  globalThis.EventSource = class {
    constructor(url) {
      this.url = url
      this.handlers = {}
      this.closed = false
      made.push(this)
    }
    addEventListener(type, fn) {
      ;(this.handlers[type] ||= []).push(fn)
    }
    close() {
      this.closed = true
    }
    fire(type, data) {
      for (const f of this.handlers[type] || []) {
        f({ data })
      }
    }
  }
  const { onGlobal } = await import('../plugins/ui-web/web/src/api.ts')
  const got = []
  const offA = onGlobal('session', (e) => got.push(['a', e.data]))
  const offB = onGlobal('session', (e) => got.push(['b', e.data]))
  const offC = onGlobal('session', () => {
    throw new Error('one bad listener does not stop the others')
  })
  assert.equal(made.length, 1)
  made[0].fire('session', 'x')
  assert.deepEqual(got, [
    ['a', 'x'],
    ['b', 'x'],
  ])
  offA()
  offC()
  assert.equal(made[0].closed, false)
  offB()
  assert.equal(made[0].closed, true)
  onGlobal('session', () => {})
  assert.equal(made.length, 2, 'a new listener reopens')
})
