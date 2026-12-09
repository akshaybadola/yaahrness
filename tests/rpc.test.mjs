/**
 * kernel/rpc.ts: messages come from other processes, so they are untrusted input.
 *
 * Example:
 *   node --test tests/rpc.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { Peer, lines } from '../kernel/rpc.ts'

test('lines: splits chunks, reports junk, drops over-long lines without buffering them', async () => {
  const s = new PassThrough()
  const got = []
  const junk = []
  lines(
    s,
    (m) => got.push(m),
    (l) => junk.push(l),
    { maxLine: 16 },
  )
  s.write('{"a":1}\n{"b"')
  s.write(':2}\nnot json\n')
  s.write('{"x":"' + 'y'.repeat(40))
  s.write('"}\n{"c":3}')
  s.end()
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(got, [{ a: 1 }, { b: 2 }, { c: 3 }])
  assert.equal(junk[0], 'not json')
  assert.match(junk[1], /longer than 16 bytes dropped/)
})

test('Peer: inherited names are not methods; malformed messages are ignored', async () => {
  const sent = []
  const p = new Peer({ send: (m) => sent.push(m), methods: { ping: () => 'pong' } })
  await p.receive({ jsonrpc: '2.0', id: 1, method: 'toString', params: {} })
  await p.receive({ jsonrpc: '2.0', id: 2, method: 'ping', params: {} })
  await p.receive(null)
  await p.receive([1, 2])
  await p.receive({ id: { x: 1 }, result: 1 })
  assert.match(sent[0].error.message, /unknown method "toString"/)
  assert.equal(sent[1].result, 'pong')
  assert.equal(sent.length, 2)
})

test('Peer.decode: a "__proto__" key does not change the prototype', () => {
  const p = new Peer({ send: () => {} })
  const v = p.decode(JSON.parse('{"__proto__": {"polluted": true}, "ok": 1}'))
  assert.equal(Object.getPrototypeOf(v), Object.prototype)
  assert.equal(v.polluted, undefined)
  assert.equal(v.ok, 1)
})
