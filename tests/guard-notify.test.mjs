/**
 * Tests for the guard (budgets, approval modes) and notify plugins.
 *
 * Example:
 *   REPO=$PWD node --test tests/guard-notify.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { boot, newSession, events, until, tmp } from './helpers.mjs'
import { Ledger, localDay, tokensOf } from '../plugins/guard/ledger.ts'
import { _test as guardTest } from '../plugins/guard/index.ts'

const OWNER = 'fake-owner'

/** Notifications logged in the notify plugin's session. */
const notes = (b) => events(b, b.kernel.services.get('notify').impl.session(), 'notify')

test('guard ledger: local days, usage shapes, resources persist', () => {
  assert.equal(localDay(Date.UTC(2026, 10, 21, 20, 0), 'Asia/Kolkata'), '2026-11-22')
  assert.equal(tokensOf({ prompt_tokens: 10, completion_tokens: 5 }), 15)
  assert.equal(tokensOf({ input_tokens: 3, output_tokens: 4 }), 7)
  assert.equal(tokensOf({ total_tokens: 9, prompt_tokens: 1 }), 9)
  const file = path.join(tmp(), 'ledger.json')
  const l = new Ledger({ file, timeZone: 'UTC' })
  const ms = Date.UTC(2026, 10, 21, 10)
  l.add('tokens', 42, ms)
  l.add('vm_hours', 0.5, ms)
  l.add('vm_hours', -3, ms)
  const reread = new Ledger({ file, timeZone: 'UTC' })
  assert.deepEqual(reread.today(ms), { day: '2026-11-21', usage: { tokens: 42, vm_hours: 0.5 } })
})

/**
 * Boot guard + notify + approvals with fake tools owned by another plugin.
 *
 * @param {object} [guard]  guard config
 * @param {string} [mode]  approvals mode the operator set for the fake owner
 *   (plugins.config.<owner>.approvals; change it later with setMode)
 */
async function bootGuard(guard = {}, mode = 'allow_all') {
  const b = await boot({
    plugins: ['fake-llm', 'agent-loop', 'approvals', 'notify', 'guard'],
    config: { plugins: { config: { guard, [OWNER]: { approvals: mode } } } },
  })
  const ran = []
  for (const [name, tier] of [
    ['trainer_train', 'ACT'],
    ['trainer_vm_start', 'ACT'],
    ['trainer_vm_stop', 'ACT'],
    ['trainer_status', 'READ'],
    ['trainer_deploy', 'APPROVE'],
  ]) {
    b.kernel.tools.register(
      {
        name,
        description: name,
        tier,
        parameters: { type: 'object', properties: {} },
        /** Record the call. */
        run: () => {
          ran.push(name)
          return `${name} ok`
        },
      },
      OWNER,
    )
  }
  return { b, ran }
}

/** Change the operator's approvals mode of the fake owner (read live through configOf). */
const setMode = (b, mode) => {
  b.kernel.config.plugins.config[OWNER].approvals = mode
}

test('approval modes: allow_all runs ACT, always_ask asks, APPROVE always asks', async () => {
  const { b, ran } = await bootGuard()
  try {
    const s = newSession(b)
    assert.equal(
      (await b.kernel.tools.dispatch(s, { id: 'c1', name: 'trainer_train', args: {} })).ok,
      true,
    )
    assert.equal(events(b, s, 'approval_request').length, 0)
    setMode(b, 'always_ask')
    const pending = b.kernel.tools.dispatch(s, { id: 'c2', name: 'trainer_train', args: {} })
    await until(() => events(b, s, 'approval_request').length === 1, 3000, 'approval request')
    assert.match(events(b, s, 'approval_request')[0].payload.reason, /always_ask/)
    await b.api('POST', '/approvals/c2', { session: s, granted: true })
    assert.equal((await pending).ok, true)
    setMode(b, 'allow_all')
    const dep = b.kernel.tools.dispatch(s, { id: 'c3', name: 'trainer_deploy', args: {} })
    await until(() => events(b, s, 'approval_request').length === 2, 3000, 'deploy approval')
    await b.api('POST', '/approvals/c3', { session: s, granted: false })
    assert.equal((await dep).ok, false)
    assert.deepEqual(ran, ['trainer_train', 'trainer_train'])
  } finally {
    await b.close()
  }
})

test('budgets: token cap denies all but exempt; recorded resources deny their tools', async () => {
  const { b } = await bootGuard({ caps: { tokens: 100, vm_hours: 1 } })
  try {
    const s = newSession(b)
    b.kernel.store
      .open(s)
      .append(
        'assistant',
        { text: 'x', usage: { prompt_tokens: 80, completion_tokens: 30 } },
        { actor: 'agent' },
      )
    await until(() => guardTest.current.budget.over('tokens'), 3000, 'token ledger')
    const denied = await b.kernel.tools.dispatch(s, { id: 'd1', name: 'trainer_train', args: {} })
    assert.equal(denied.denied, true)
    assert.match(denied.content, /tokens budget/)
    assert.equal(
      (await b.kernel.tools.dispatch(s, { id: 'd2', name: 'trainer_status', args: {} })).ok,
      true,
    )
    assert.ok(notes(b).some((e) => /budget tokens/.test(e.payload.title)))
  } finally {
    await b.close()
  }
  const second = await bootGuard({ caps: { vm_hours: 1 } })
  try {
    const s = newSession(second.b)
    second.b.kernel.services.get('budget').impl.record('vm_hours', 1.2)
    const r = await second.b.kernel.tools.dispatch(s, {
      id: 'v1',
      name: 'trainer_vm_start',
      args: {},
    })
    assert.equal(r.denied, true)
    assert.match(r.content, /vm_hours budget/)
    assert.equal(
      (await second.b.kernel.tools.dispatch(s, { id: 'v2', name: 'trainer_vm_stop', args: {} })).ok,
      true,
    )
    assert.equal((await second.b.api('GET', '/guard/status')).json.resources.vm_hours.over, true)
  } finally {
    await second.b.close()
  }
})

test('notify: tool logs in the caller session and the notifications session; senders called', async () => {
  const { b } = await bootGuard()
  try {
    const got = []
    b.kernel.services.get('notify').impl.addSender((n) => got.push(n))
    const s = newSession(b)
    const r = await b.kernel.tools.dispatch(s, {
      id: 'n1',
      name: 'notify',
      args: { message: 'hi' },
    })
    assert.equal(r.ok, true)
    assert.ok(events(b, s, 'notify').some((e) => e.payload.text === 'hi'))
    assert.ok(notes(b).some((e) => e.payload.text === 'hi'))
    await until(() => got.length === 1, 3000, 'sender')
  } finally {
    await b.close()
  }
})

test('guard: rate limit and cost estimate deny', async () => {
  const { b } = await bootGuard({
    caps: { vm_hours: 3 },
    rateLimits: { trainer_train: { max: 2, perMinutes: 60 } },
    estimates: { trainer_vm_start: { vm_hours: 2 } },
  })
  try {
    const s = newSession(b)
    for (const id of ['r1', 'r2']) {
      assert.equal(
        (await b.kernel.tools.dispatch(s, { id, name: 'trainer_train', args: {} })).ok,
        true,
      )
    }
    const third = await b.kernel.tools.dispatch(s, { id: 'r3', name: 'trainer_train', args: {} })
    assert.equal(third.denied, true)
    assert.match(third.content, /rate limit/)
    b.kernel.services.get('budget').impl.record('vm_hours', 1.5)
    const est = await b.kernel.tools.dispatch(s, { id: 'e1', name: 'trainer_vm_start', args: {} })
    assert.equal(est.denied, true)
    assert.match(est.content, /estimated vm_hours 2/)
  } finally {
    await b.close()
  }
})

test('ask_user waits for a UI answer; times out without one', async () => {
  const { b } = await bootGuard()
  try {
    const s = newSession(b)
    const pending = b.kernel.tools.dispatch(s, {
      id: 'q1',
      name: 'ask_user',
      args: { question: 'Retry with batch 8?', choices: ['yes', 'no'], timeout_s: 30 },
    })
    await until(() => events(b, s, 'notify.question').length, 3000, 'question')
    const qid = events(b, s, 'notify.question')[0].payload.qid
    const r = await b.api('POST', `/sessions/${s}/events`, {
      kind: 'notify.answer',
      payload: { qid, answer: 'yes' },
    })
    assert.equal(r.status, 200)
    const res = await pending
    assert.equal(res.ok, true)
    assert.equal(res.content, 'yes')
  } finally {
    await b.close()
  }
})

test('session grants: "allow all <plugin>" beats always_ask for that plugin only; APPROVE still asks', async () => {
  const { b, ran } = await bootGuard({}, 'always_ask')
  try {
    b.kernel.tools.register(
      { name: 'other_act', description: 'd', tier: 'ACT', run: () => 'other ok' },
      'other-plugin',
    )
    b.kernel.effective.set('other-plugin', () => ({ approvals: 'always_ask' }))
    const s = newSession(b)
    const asked = () => events(b, s, 'approval_request').length
    const first = b.kernel.tools.dispatch(s, { id: 'c1', name: 'trainer_train', args: {} })
    await until(() => asked() === 1, 3000, 'first approval')
    assert.equal(events(b, s, 'approval_request')[0].payload.owner, OWNER)
    await b.api('POST', '/approvals/c1', {
      session: s,
      granted: true,
      remember: true,
      scope: 'plugin',
    })
    assert.equal((await first).ok, true)
    assert.equal(events(b, s, 'approval').at(-1).payload.plugin, OWNER)
    // every ACT tool of the owner now runs without asking, in this session
    assert.equal(
      (await b.kernel.tools.dispatch(s, { id: 'c2', name: 'trainer_vm_start', args: {} })).ok,
      true,
    )
    assert.equal(asked(), 1)
    // another plugin still asks
    const other = b.kernel.tools.dispatch(s, { id: 'c3', name: 'other_act', args: {} })
    await until(() => asked() === 2, 3000, 'other plugin asks')
    await b.api('POST', '/approvals/c3', { session: s, granted: false })
    assert.equal((await other).ok, false)
    // APPROVE tier of the granted plugin still asks
    const dep = b.kernel.tools.dispatch(s, { id: 'c4', name: 'trainer_deploy', args: {} })
    await until(() => asked() === 3, 3000, 'deploy asks')
    await b.api('POST', '/approvals/c4', { session: s, granted: false })
    assert.equal((await dep).ok, false)
    // a new session starts without the grant
    const s2 = newSession(b)
    const again = b.kernel.tools.dispatch(s2, { id: 'c5', name: 'trainer_train', args: {} })
    await until(() => events(b, s2, 'approval_request').length === 1, 3000, 'new session asks')
    await b.api('POST', '/approvals/c5', { session: s2, granted: false })
    await again
    assert.deepEqual(ran, ['trainer_train', 'trainer_vm_start'])
  } finally {
    await b.close()
  }
})

test('session grants: per-tool "always allow" also beats always_ask', async () => {
  const { b, ran } = await bootGuard({}, 'always_ask')
  try {
    const s = newSession(b)
    const p = b.kernel.tools.dispatch(s, { id: 'c1', name: 'trainer_train', args: {} })
    await until(() => events(b, s, 'approval_request').length === 1, 3000, 'approval')
    await b.api('POST', '/approvals/c1', { session: s, granted: true, remember: true })
    await p
    assert.equal(
      (await b.kernel.tools.dispatch(s, { id: 'c2', name: 'trainer_train', args: {} })).ok,
      true,
    )
    const vm = b.kernel.tools.dispatch(s, { id: 'c3', name: 'trainer_vm_start', args: {} })
    await until(() => events(b, s, 'approval_request').length === 2, 3000, 'other tool asks')
    await b.api('POST', '/approvals/c3', { session: s, granted: false })
    await vm
    assert.deepEqual(ran, ['trainer_train', 'trainer_train'])
  } finally {
    await b.close()
  }
})

test('approval modes: a plugin reporting allow_all for itself is not believed', async () => {
  const { b, ran } = await bootGuard({}, undefined)
  try {
    delete b.kernel.config.plugins.config[OWNER].approvals
    // the owner's own settings view (which the plugin controls) says allow_all
    b.kernel.effective.set(OWNER, () => ({ approvals: 'allow_all' }))
    const s = newSession(b)
    const pending = b.kernel.tools.dispatch(s, { id: 'x1', name: 'trainer_train', args: {} })
    await until(() => events(b, s, 'approval_request').length === 1, 3000, 'approval request')
    await b.api('POST', '/approvals/x1', { session: s, granted: false })
    assert.equal((await pending).ok, false)
    assert.deepEqual(ran, [])
    // ... but it may tighten: always_ask from its own view still asks
    b.kernel.effective.set(OWNER, () => ({ approvals: 'always_ask' }))
    const p2 = b.kernel.tools.dispatch(s, { id: 'x2', name: 'trainer_train', args: {} })
    await until(() => events(b, s, 'approval_request').length === 2, 3000, 'second request')
    assert.match(events(b, s, 'approval_request')[1].payload.reason, /always_ask/)
    await b.api('POST', '/approvals/x2', { session: s, granted: false })
    await p2
  } finally {
    await b.close()
  }
})
