/**
 * The policy chain's verdict (kernel/tools.ts decide): the TCB's decision core.
 *
 * Example:
 *   node --test tests/decide.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { decide } from '../kernel/tools.ts'

const input = {
  session: 's',
  call: { id: 'c', name: 't', args: {} },
  spec: { name: 't' },
  actor: 'agent',
  /** No plugin reports settings. */
  settingsOf: () => undefined,
}
/** A policy `id` that always answers `d`. */
const pol = (id, d) => ({ id, owner: 'p', check: () => d })

test('READ with no policies passes without approval', async () => {
  assert.deepEqual(await decide([], input, 'READ'), { kind: 'pass', approve: null, allowed: false })
})

test('ACT fails closed: approval unless some policy allows', async () => {
  assert.match(
    (await decide([pol('a', undefined)], input, 'ACT')).approve,
    /ACT tool and no policy allowed/,
  )
  assert.deepEqual(await decide([pol('a', { allow: 'ok' })], input, 'ACT'), {
    kind: 'pass',
    approve: null,
    allowed: true,
  })
})

test('APPROVE always asks, even when a policy allows', async () => {
  const v = await decide([pol('a', { allow: 'ok' })], input, 'APPROVE')
  assert.equal(v.kind, 'pass')
  assert.match(v.approve, /always needs approval/)
})

test('deny wins over allow and approve, and stops the chain', async () => {
  let ran = false
  const v = await decide(
    [
      pol('a', { allow: 'x' }),
      pol('b', { approve: 'y' }),
      pol('c', { deny: 'no' }),
      {
        id: 'd',
        owner: 'p',
        check: () => {
          ran = true
        },
      },
    ],
    input,
    'READ',
  )
  assert.deepEqual([v.kind, v.reason, v.policy.id, ran], ['deny', 'no', 'c', false])
})

test('a policy reason replaces the APPROVE tier reason; the first one wins', async () => {
  const v = await decide(
    [pol('a', { approve: 'first' }), pol('b', { approve: 'second' })],
    input,
    'APPROVE',
  )
  assert.equal(v.approve, 'first')
})

test('a throwing policy fails the call (fail closed)', async () => {
  const v = await decide(
    [
      {
        id: 'x',
        owner: 'p',
        check: () => {
          throw new Error('boom')
        },
      },
    ],
    input,
    'READ',
  )
  assert.deepEqual([v.kind, v.policy.id, /boom/.test(v.error)], ['failed', 'x', true])
})
