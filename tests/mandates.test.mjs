/**
 * Mandates (kernel/mandates.ts, docs/SECURITY.md finding R): a human-approved envelope that lets
 * tool calls run without a card. Covers the approval window, narrow-only edits, one per chat,
 * forks, fail-closed checkers, budgets, expiry, restart, the human-only routes and the log.
 *
 * Example:
 *   REPO=$PWD node --test tests/mandates.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { boot, newSession, events, until } from './helpers.mjs'
import { Mandates, matchArgs, checkArgsEnvelope, windowClosed } from '../kernel/mandates.ts'

/** Register a test tool owned by "test". */
const reg = (b, spec) => b.kernel.tools.register({ description: 'd', ...spec }, 'test')
/** Dispatch a tool call with a random id. */
const call = (b, s, name, args = {}, id = 'c' + Math.random().toString(36).slice(2, 7)) =>
  b.kernel.tools.dispatch(s, { id, name, args })
/** A time `h` hours from now (seconds since the epoch). */
const soon = (h = 1) => Date.now() / 1000 + h * 3600
/** A rule pinning `text` to one value, for a tool with no checker of its own. */
const pin = (text, maxCalls) => ({
  tool: 'danger',
  ...(maxCalls ? { maxCalls } : {}),
  envelope: { args: { properties: { text: { const: text } }, required: ['text'] } },
})
/** A kernel with an APPROVE tool `danger` (counts its runs), no policies. */
async function setup(extra = {}) {
  const b = await boot(extra)
  const ran = []
  reg(b, {
    name: 'danger',
    tier: 'APPROVE',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' }, n: { type: 'integer' } },
    },
    run: (a) => {
      ran.push(a)
      return 'ran'
    },
  })
  return { b, ran }
}
/** Dispatch and answer the card if one opens: resolves {r, asked}. */
async function dispatchAnswering(b, s, name, args, grant = false) {
  const id = 'q' + Math.random().toString(36).slice(2, 7)
  const p = call(b, s, name, args, id)
  let asked = false
  const t = setInterval(() => {
    if (b.kernel.tools.pending.has(`${s}:${id}`)) {
      asked = true
      b.kernel.tools.resolveApproval(s, id, { granted: grant, reason: 'test' })
    }
  }, 10)
  try {
    return { r: await p, asked }
  } finally {
    clearInterval(t)
  }
}

test('mandate: a covered APPROVE call runs without a card and is logged; others still ask', async () => {
  const { b, ran } = await setup()
  try {
    const s = newSession(b)
    const m = await b.kernel.mandates.propose(s, {
      title: 't',
      expires: soon(),
      rules: [pin('hi', 2)],
    })
    await b.kernel.mandates.approve(m.id)
    const ok = await dispatchAnswering(b, s, 'danger', { text: 'hi' })
    assert.equal(ok.asked, false)
    assert.equal(ok.r.content, 'ran')
    const other = await dispatchAnswering(b, s, 'danger', { text: 'other' }, false)
    assert.equal(other.asked, true, 'outside the envelope: a card')
    assert.equal(other.r.denied, true)
    const extra = await dispatchAnswering(b, s, 'danger', { text: 'hi', n: 1 }, false)
    assert.equal(extra.asked, true, 'an argument the envelope does not list is refused')
    assert.deepEqual(ran, [{ text: 'hi' }])
    const use = events(b, s, 'mandate_use')
    assert.equal(use.length, 1)
    assert.equal(use[0].actor, 'system')
    assert.equal(use[0].payload.tool, 'danger')
    assert.deepEqual(
      events(b, s, 'mandate').map((e) => e.payload.action),
      ['proposed', 'approved'],
    )
  } finally {
    await b.close()
  }
})

test('mandate: maxCalls counts uses; the next call asks; an exhausted mandate says so', async () => {
  const { b } = await setup()
  try {
    const s = newSession(b)
    const m = await b.kernel.mandates.propose(s, {
      title: 't',
      expires: soon(),
      rules: [pin('hi', 2)],
    })
    await b.kernel.mandates.approve(m.id)
    for (let i = 0; i < 2; i++) {
      assert.equal((await dispatchAnswering(b, s, 'danger', { text: 'hi' })).asked, false)
    }
    assert.equal((await dispatchAnswering(b, s, 'danger', { text: 'hi' })).asked, true)
    assert.equal(b.kernel.mandates.get(m.id).status, 'exhausted')
  } finally {
    await b.close()
  }
})

test('mandate: concurrent calls cannot overshoot maxCalls', async () => {
  const { b, ran } = await setup()
  try {
    const s = newSession(b)
    const m = await b.kernel.mandates.propose(s, {
      title: 't',
      expires: soon(),
      rules: [pin('hi', 3)],
    })
    await b.kernel.mandates.approve(m.id)
    const rs = await Promise.all(
      Array.from({ length: 8 }, () => dispatchAnswering(b, s, 'danger', { text: 'hi' })),
    )
    assert.equal(rs.filter((x) => !x.asked).length, 3)
    assert.equal(ran.length, 3)
  } finally {
    await b.close()
  }
})

test('mandate: approval only before the agent acted; any assistant, tool or inject event closes it', async () => {
  const { b } = await setup()
  try {
    for (const kind of ['assistant', 'tool_call', 'inject', 'approval_request', 'request']) {
      const s = newSession(b)
      const m = await b.kernel.mandates.propose(s, {
        title: 't',
        expires: soon(),
        rules: [pin('hi')],
      })
      b.kernel.store.open(s).append(kind, {}, { actor: 'agent' })
      await assert.rejects(b.kernel.mandates.approve(m.id), /before the agent acts/, kind)
      assert.equal(b.kernel.mandates.get(m.id).status, 'proposed')
    }
    // user text first is fine (the user's own words); a user event from another actor is not
    const s2 = newSession(b)
    b.kernel.store.open(s2).append('user', { text: 'hi' }, { actor: 'user' })
    const m2 = await b.kernel.mandates.propose(s2, {
      title: 't',
      expires: soon(),
      rules: [pin('hi')],
    })
    await b.kernel.mandates.approve(m2.id)
    const s3 = newSession(b)
    b.kernel.store.open(s3).append('user', { text: 'woken' }, { actor: 'system' })
    await assert.rejects(
      b.kernel.mandates.propose(s3, { title: 't', expires: soon(), rules: [pin('hi')] }),
      /before the agent acts/,
    )
  } finally {
    await b.close()
  }
})

test('mandate: an active mandate can only narrow; widening is refused', async () => {
  const { b } = await setup()
  try {
    const s = newSession(b)
    const exp = soon(2)
    const m = await b.kernel.mandates.propose(s, {
      title: 't',
      expires: exp,
      rules: [pin('a', 5), pin('b')],
    })
    await b.kernel.mandates.approve(m.id)
    assert.throws(() => b.kernel.mandates.narrow(m.id, { expires: exp + 10 }), /only move earlier/)
    assert.throws(() => b.kernel.mandates.narrow(m.id, { maxCalls: { r1: 9 } }), /only go down/)
    assert.throws(() => b.kernel.mandates.narrow(m.id, { maxCalls: { r1: 5 } }), /only go down/)
    // an unlimited rule may get a limit (narrower), a limit may drop, an expiry may move earlier
    const n = b.kernel.mandates.narrow(m.id, { expires: exp - 600, maxCalls: { r1: 2, r2: 7 } })
    assert.equal(n.rules[0].maxCalls, 2)
    assert.equal(n.rules[1].maxCalls, 7)
    // removing a rule; removing the last one revokes
    b.kernel.mandates.narrow(m.id, { remove: ['r1'] })
    assert.deepEqual(
      b.kernel.mandates.get(m.id).rules.map((r) => r.id),
      ['r2'],
    )
    b.kernel.mandates.narrow(m.id, { remove: ['r2'] })
    assert.equal(b.kernel.mandates.get(m.id).status, 'revoked')
    assert.throws(() => b.kernel.mandates.narrow(m.id, { expires: exp - 900 }), /is revoked/)
    assert.ok(events(b, s, 'mandate').every((e) => e.actor === 'user' || e.actor === 'system'))
  } finally {
    await b.close()
  }
})

test('mandate: edits made while approving can only narrow too', async () => {
  const { b } = await setup()
  try {
    const s = newSession(b)
    const exp = soon(2)
    const m = await b.kernel.mandates.propose(s, { title: 't', expires: exp, rules: [pin('a', 5)] })
    await assert.rejects(b.kernel.mandates.approve(m.id, { maxCalls: { r1: 50 } }), /only go down/)
    const a = await b.kernel.mandates.approve(m.id, { maxCalls: { r1: 3 }, expires: exp - 60 })
    assert.equal(a.rules[0].maxCalls, 3)
    assert.equal(a.status, 'active')
  } finally {
    await b.close()
  }
})

test('mandate: one per chat; a fork starts without one and past the window never gets one', async () => {
  const { b, ran } = await setup()
  try {
    const s = newSession(b)
    const m = await b.kernel.mandates.propose(s, {
      title: 't',
      expires: soon(),
      rules: [pin('hi')],
    })
    await assert.rejects(
      b.kernel.mandates.propose(s, { title: 'two', expires: soon(), rules: [pin('hi')] }),
      /already has a mandate/,
    )
    await b.kernel.mandates.approve(m.id)
    await assert.rejects(
      b.kernel.mandates.propose(s, { title: 'two', expires: soon(), rules: [pin('hi')] }),
      /already has a mandate/,
    )
    // run something (the agent acts), then fork after it
    await dispatchAnswering(b, s, 'danger', { text: 'hi' })
    const st = b.kernel.store.open(s)
    const f = b.kernel.store.fork(s, st.lastSeq, { title: 'fork', actor: 'user' })
    assert.equal(b.kernel.mandates.forSession(f.id), undefined)
    const r = await dispatchAnswering(b, f.id, 'danger', { text: 'hi' }, false)
    assert.equal(r.asked, true, 'the fork asks again')
    await assert.rejects(
      b.kernel.mandates.propose(f.id, { title: 'late', expires: soon(), rules: [pin('hi')] }),
      /before the agent acts/,
    )
    assert.equal(ran.length, 1)
  } finally {
    await b.close()
  }
})

test('mandate: revoke, reject and expiry end it; a call then asks', async () => {
  let now = 1_000_000
  const { b } = await setup()
  try {
    const mk = new Mandates({
      dir: b.home + '/st2',
      store: b.kernel.store,
      tools: b.kernel.tools,
      now: () => now,
    })
    const s = newSession(b)
    const m = await mk.propose(s, { title: 't', expires: now + 100, rules: [pin('hi')] })
    await mk.approve(m.id)
    const spec = b.kernel.tools.get('danger')
    assert.ok(
      'mandate' in (await mk.cover(s, { id: 'a', name: 'danger', args: { text: 'hi' } }, spec)),
    )
    now += 101
    assert.match(
      (await mk.cover(s, { id: 'b', name: 'danger', args: { text: 'hi' } }, spec)).reason,
      /no active mandate/,
    )
    assert.equal(mk.get(m.id).status, 'expired')
    const s2 = newSession(b)
    const m2 = await mk.propose(s2, { title: 't', expires: now + 100, rules: [pin('hi')] })
    mk.revoke(m2.id, 'rejected')
    assert.equal(mk.forSession(s2), undefined)
    await assert.rejects(mk.approve(m2.id), /is revoked/)
    // a limit of the mandate's life
    await assert.rejects(
      mk.propose(newSession(b), { title: 't', expires: now + 90 * 86400, rules: [pin('hi')] }),
      /days away/,
    )
    await assert.rejects(
      mk.propose(newSession(b), { title: 't', expires: now - 1, rules: [pin('hi')] }),
      /in the future/,
    )
  } finally {
    await b.close()
  }
})

test('mandate: a checker that throws, is too slow, refuses or returns junk leads to a card (fail closed)', async () => {
  const b = await boot()
  try {
    const verdicts = []
    const slow = () => new Promise(() => {})
    reg(b, {
      name: 'checked',
      tier: 'APPROVE',
      envelope: { check: (env, args) => verdicts.shift()(env, args) },
      run: () => 'ran',
    })
    const s = newSession(b)
    const m = await b.kernel.mandates.propose(s, {
      title: 't',
      expires: soon(),
      rules: [{ tool: 'checked', envelope: { any: 1 } }],
    })
    await b.kernel.mandates.approve(m.id)
    b.kernel.mandates = new Mandates({
      dir: b.home + '/st3',
      store: b.kernel.store,
      tools: b.kernel.tools,
      checkTimeoutMs: 50,
    })
    const m2 = await b.kernel.mandates.propose(newSession(b), {
      title: 't',
      expires: soon(),
      rules: [{ tool: 'checked', envelope: {} }],
    })
    // use a fresh chat on the fresh store
    const s2 = m2.session
    await b.kernel.mandates.approve(m2.id)
    for (const v of [
      () => {
        throw new Error('boom')
      },
      slow,
      () => false,
      () => 'no: a reason',
      () => ({ ok: false, reason: 'x' }),
      () => ({ ok: true, cost: 0 }),
      () => 1,
      () => undefined,
    ]) {
      verdicts.push(v)
      const r = await dispatchAnswering(b, s2, 'checked', {}, false)
      assert.equal(r.asked, true, String(v))
    }
    verdicts.push(() => true)
    assert.equal((await dispatchAnswering(b, s2, 'checked', {})).asked, false)
    verdicts.push(() => ({ ok: true, cost: 2 }))
    assert.equal((await dispatchAnswering(b, s2, 'checked', {})).asked, false)
    assert.equal(b.kernel.mandates.get(m2.id).used.r1, 3, 'cost counts against the budget')
  } finally {
    await b.close()
  }
})

test('mandate: the checker gets the envelope, the args, the mandate and what the owner pinned at approval', async () => {
  const b = await boot()
  try {
    let seen
    reg(b, {
      name: 'checked',
      tier: 'ACT',
      envelope: {
        pin: (env, ctx) => ({ commit: 'abc', mandate: ctx.mandate }),
        validate: (env) => (env?.bad ? 'bad envelope' : undefined),
        check: (env, args, ctx) => {
          seen = { env, args, ctx }
          return true
        },
      },
      run: () => 'ran',
    })
    const s = newSession(b)
    await assert.rejects(
      b.kernel.mandates.propose(s, {
        title: 't',
        expires: soon(),
        rules: [{ tool: 'checked', envelope: { bad: 1 } }],
      }),
      /bad envelope/,
    )
    const m = await b.kernel.mandates.propose(s, {
      title: 't',
      commit: 'branch agent/*',
      expires: soon(),
      rules: [{ tool: 'checked', envelope: { keys: { lr: [1] } } }],
    })
    await b.kernel.mandates.approve(m.id)
    assert.equal(b.kernel.mandates.get(m.id).pinned.r1.commit, 'abc')
    b.kernel.tools.policies = [{ id: 'ask', owner: 'test', check: () => ({ approve: 'ask' }) }]
    await dispatchAnswering(b, s, 'checked', { x: 1 })
    assert.deepEqual(seen.env, { keys: { lr: [1] } })
    assert.deepEqual(seen.args, { x: 1 })
    assert.equal(seen.ctx.pinned.commit, 'abc')
    assert.equal(seen.ctx.mandate.commit, 'branch agent/*')
    // a pin that fails refuses the approval
    reg(b, {
      name: 'badpin',
      tier: 'ACT',
      envelope: {
        check: () => true,
        pin: () => {
          throw new Error('no vm')
        },
      },
      run: () => 'x',
    })
    const s2 = newSession(b)
    const m2 = await b.kernel.mandates.propose(s2, {
      title: 't',
      expires: soon(),
      rules: [{ tool: 'badpin', envelope: {} }],
    })
    await assert.rejects(b.kernel.mandates.approve(m2.id), /could not pin.*no vm/)
    assert.equal(b.kernel.mandates.get(m2.id).status, 'proposed')
  } finally {
    await b.close()
  }
})

test('mandate: a tool without a checker needs an args schema; unknown tools and bad schemas are refused', async () => {
  const { b } = await setup()
  try {
    const s = newSession(b)
    const bad = (rules, re) =>
      assert.rejects(b.kernel.mandates.propose(s, { title: 't', expires: soon(), rules }), re)
    await bad([{ tool: 'danger' }], /needs envelope.args/)
    await bad([{ tool: 'danger', envelope: {} }], /needs envelope.args/)
    await bad([{ tool: 'nope', envelope: { args: {} } }], /no tool named/)
    await bad([{ tool: 'dan*', envelope: { args: {} } }], /exact name/)
    await bad([{ tool: 'danger', maxCalls: 0, envelope: { args: {} } }], /maxCalls/)
    await bad(
      [{ tool: 'danger', envelope: { args: { properties: { text: { cnst: 'x' } } } } }],
      /unknown keyword/,
    )
    await bad([{ tool: 'danger', envelope: { args: { oneOf: [] } } }], /unknown keyword/)
    await bad([], /rules must be/)
    await assert.rejects(
      b.kernel.mandates.propose(s, { title: '', expires: soon(), rules: [pin('x')] }),
      /title/,
    )
    await assert.rejects(
      b.kernel.mandates.propose(s, {
        title: 't',
        commit: 'whatever',
        expires: soon(),
        rules: [pin('x')],
      }),
      /commit must be/,
    )
  } finally {
    await b.close()
  }
})

test('mandate: matchArgs is strict (unlisted args refused, const, enum, range, pattern, type)', () => {
  const sc = {
    properties: {
      lr: { enum: [1e-5, 2e-5] },
      n: { type: 'integer', minimum: 1, maximum: 10 },
      name: { type: 'string', pattern: 'exp-[a-z]+', maxLength: 12 },
      cfg: { const: { a: [1, 2] } },
    },
    required: ['lr'],
  }
  assert.equal(matchArgs(sc, { lr: 1e-5, n: 3, name: 'exp-abc', cfg: { a: [1, 2] } }), null)
  assert.match(matchArgs(sc, {}), /required/)
  assert.match(matchArgs(sc, { lr: 3 }), /one of/)
  assert.match(matchArgs(sc, { lr: 1e-5, n: 0 }), /below/)
  assert.match(matchArgs(sc, { lr: 1e-5, n: 11 }), /above/)
  assert.match(matchArgs(sc, { lr: 1e-5, n: 1.5 }), /integer/)
  assert.match(matchArgs(sc, { lr: 1e-5, name: 'exp-ABC' }), /match/)
  assert.match(matchArgs(sc, { lr: 1e-5, name: 'exp-abcdefghijklm' }), /longer|match/)
  assert.match(matchArgs(sc, { lr: 1e-5, cfg: { a: [1, 3] } }), /must be/)
  assert.match(matchArgs(sc, { lr: 1e-5, extra: 1 }), /not allowed/)
  assert.equal(matchArgs({ ...sc, additionalProperties: true }, { lr: 1e-5, extra: 1 }), null)
  assert.equal(matchArgs({}, {}), null)
  assert.match(matchArgs({}, { a: 1 }), /not allowed/)
  assert.equal(
    matchArgs({ properties: { __proto__: { const: 1 } } }, { constructor: 1 }) !== null,
    true,
  )
  assert.equal(checkArgsEnvelope({ properties: { a: { pattern: '(' } } }) !== null, true)
})

test('mandate: windowClosed names the offending event', () => {
  assert.equal(
    windowClosed([
      { kind: 'session' },
      { kind: 'user', actor: 'user' },
      { kind: 'mandate', actor: 'user' },
    ]),
    null,
  )
  assert.match(windowClosed([{ kind: 'system', actor: 'system' }]), /"system" event/)
  assert.match(windowClosed([{ kind: 'meta', actor: 'agent' }]), /"meta" event/)
})

test('mandate: only kernel code writes mandate events; plugins and the UI cannot', async () => {
  const { b } = await setup({ plugins: [] })
  try {
    const s = newSession(b)
    const k = b.kernel.api('evil', {
      manifest: {
        id: 'evil',
        capabilities: { sessions: ['all'], events: { append: ['mandate', 'mandate_use', 'x.y'] } },
      },
    })
    for (const kind of ['mandate', 'mandate_use']) {
      assert.throws(
        () => k.log.append(s, kind, { action: 'approved' }),
        /written by the kernel only/,
      )
    }
    assert.equal(k.mandates, undefined, 'plugins have no mandate API at all')
    for (const kind of ['mandate', 'mandate_use', 'mandate.approved']) {
      const r = await b.api('POST', `/sessions/${s}/events`, {
        kind,
        payload: { action: 'approved' },
      })
      assert.ok(r.status >= 400, `${kind}: ${r.status}`)
    }
    assert.equal(events(b, s, 'mandate').length, 0)
    // a hand-written event is not state: nothing is covered by it
    b.kernel.store
      .open(s)
      .append(
        'mandate',
        { mandate: 'm_x', action: 'approved', status: 'active', rules: [pin('hi')] },
        { actor: 'user' },
      )
    assert.equal((await dispatchAnswering(b, s, 'danger', { text: 'hi' }, false)).asked, true)
  } finally {
    await b.close()
  }
})

test('mandate routes: human-only (token or cookie+header), propose in a new chat, approve, narrow, revoke, uses', async () => {
  const { b, ran } = await setup()
  try {
    const rule = pin('hi', 3)
    // no credentials, or a wrong token: refused
    for (const token of [null, 'x'.repeat(40)]) {
      const r = await b.api(
        'POST',
        '/mandates',
        { title: 't', expires: soon(), rules: [rule] },
        { token },
      )
      assert.equal(r.status, 403)
    }
    // a bad proposal in a NEW chat leaves no empty chat behind
    const before = b.kernel.store.list().length
    const bad = await b.api('POST', '/mandates', {
      title: 't',
      expires: soon(),
      rules: [{ tool: 'nope' }],
    })
    assert.equal(bad.status, 400)
    assert.equal(b.kernel.store.list().length, before)
    // propose without a session: a new chat is made for it
    const r = await b.api('POST', '/mandates', { title: 'sweep', expires: soon(), rules: [rule] })
    assert.equal(r.status, 200)
    const { mandate, session } = r.json
    assert.equal(mandate.status, 'proposed')
    assert.equal(b.kernel.store.open(session).title, 'sweep')
    assert.equal(
      (
        await b.api('POST', '/mandates', {
          session,
          title: 'again',
          expires: soon(),
          rules: [rule],
        })
      ).status,
      409,
    )
    // approving and widening
    const wide = await b.api('POST', `/mandates/${mandate.id}/approve`, { maxCalls: { r1: 9 } })
    assert.equal(wide.status, 409)
    const ap = await b.api('POST', `/mandates/${mandate.id}/approve`, {})
    assert.equal(ap.status, 200)
    assert.equal(ap.json.mandate.status, 'active')
    assert.equal((await b.api('POST', `/mandates/${mandate.id}/approve`, {})).status, 409)
    assert.equal((await dispatchAnswering(b, session, 'danger', { text: 'hi' })).asked, false)
    assert.deepEqual(ran, [{ text: 'hi' }])
    const uses = await b.api('GET', `/mandates/${mandate.id}/uses`)
    assert.equal(uses.json.uses.length, 1)
    assert.equal((await b.api('GET', `/mandates?session=${session}`)).json.mandates[0].used.r1, 1)
    assert.equal(
      (await b.api('POST', `/mandates/${mandate.id}/narrow`, { maxCalls: { r1: 1 } })).status,
      200,
    )
    assert.equal((await dispatchAnswering(b, session, 'danger', { text: 'hi' }, false)).asked, true)
    assert.equal(
      (await b.api('POST', `/mandates/${mandate.id}/revoke`, { reason: 'done' })).status,
      409,
      'exhausted already',
    )
    assert.equal((await b.api('GET', '/mandates/m_nope')).status, 404)
    // a chat that has begun cannot be approved into
    const s2 = newSession(b)
    const p2 = await b.api('POST', '/mandates', {
      session: s2,
      title: 't',
      expires: soon(),
      rules: [rule],
    })
    b.kernel.store.open(s2).append('assistant', {}, { actor: 'agent' })
    assert.equal((await b.api('POST', `/mandates/${p2.json.mandate.id}/approve`, {})).status, 409)
  } finally {
    await b.close()
  }
})

test('mandate: state survives a restart (0600 file); a corrupt file means no mandates', async () => {
  const { b, ran } = await setup()
  let home
  let s
  let id
  try {
    home = b.home
    s = newSession(b)
    const m = await b.kernel.mandates.propose(s, {
      title: 't',
      expires: soon(),
      rules: [pin('hi', 5)],
    })
    id = m.id
    await b.kernel.mandates.approve(id)
    await dispatchAnswering(b, s, 'danger', { text: 'hi' })
    const { statSync } = await import('node:fs')
    assert.equal(statSync(home + '/state/mandates.json').mode & 0o777, 0o600)
  } finally {
    await b.close()
  }
  const b2 = await boot({ home })
  try {
    reg(b2, {
      name: 'danger',
      tier: 'APPROVE',
      parameters: { type: 'object', properties: { text: { type: 'string' } } },
      run: () => 'ran2',
    })
    const m = b2.kernel.mandates.get(id)
    assert.equal(m.status, 'active')
    assert.equal(m.used.r1, 1)
    assert.equal((await dispatchAnswering(b2, s, 'danger', { text: 'hi' })).asked, false)
    assert.equal(b2.kernel.mandates.get(id).used.r1, 2)
    assert.equal(ran.length, 1)
  } finally {
    await b2.close()
  }
  const { writeFileSync, readdirSync } = await import('node:fs')
  writeFileSync(home + '/state/mandates.json', '{ not json')
  const b3 = await boot({ home })
  try {
    reg(b3, { name: 'danger', tier: 'APPROVE', run: () => 'x' })
    assert.equal(b3.kernel.mandates.list().length, 0)
    assert.ok(readdirSync(home + '/state').some((f) => f.includes('mandates.json.corrupt')))
    assert.equal((await dispatchAnswering(b3, s, 'danger', { text: 'hi' }, false)).asked, true)
  } finally {
    await b3.close()
  }
})

test('mandate: a policy deny is never overridden; a mandate also covers a policy that asks', async () => {
  const { b, ran } = await setup()
  try {
    const s = newSession(b)
    const m = await b.kernel.mandates.propose(s, {
      title: 't',
      expires: soon(),
      rules: [pin('hi')],
    })
    await b.kernel.mandates.approve(m.id)
    b.kernel.tools.policies = [{ id: 'no', owner: 'test', check: () => ({ deny: 'never' }) }]
    const r = await dispatchAnswering(b, s, 'danger', { text: 'hi' }, false)
    assert.match(r.r.content, /Denied by policy/)
    assert.equal(r.asked, false)
    assert.equal(ran.length, 0)
    assert.equal(events(b, s, 'mandate_use').length, 0, 'a denied call is not a use')
    b.kernel.tools.policies = [{ id: 'ask', owner: 'test', check: () => ({ approve: 'asks' }) }]
    assert.equal((await dispatchAnswering(b, s, 'danger', { text: 'hi' })).asked, false)
  } finally {
    await b.close()
  }
})

test('mandates plugin: draft tool validates, context block shows what is left', async () => {
  const b = await boot({ plugins: ['mandates'] })
  try {
    reg(b, {
      name: 'danger',
      tier: 'APPROVE',
      parameters: { type: 'object', properties: { text: { type: 'string' } } },
      run: () => 'ran',
    })
    let s = newSession(b)
    const ok = await call(b, s, 'mandate_propose', { title: 'x', hours: 2, rules: [pin('hi', 2)] })
    assert.equal(ok.ok, true, ok.content)
    assert.equal(ok.data.draft.rules.length, 1)
    assert.equal(ok.data.draft.hours, 2)
    assert.equal(
      (await call(b, s, 'mandate_propose', { title: 'x', rules: [{ tool: 'nope' }] })).ok,
      false,
    )
    assert.equal((await call(b, s, 'mandate_propose', { title: 'x', rules: [] })).ok, false)
    assert.equal(events(b, s, 'mandate').length, 0, 'drafting changes nothing in this chat')
    // the context block appears once a mandate is active (in a chat the agent has not touched)
    s = newSession(b)
    const blocks = async () =>
      (await b.kernel.collectContext(s)).map((c) => c.text || '').join('\n')
    assert.doesNotMatch(await blocks(), /mandate approved/)
    const m = await b.kernel.mandates.propose(s, {
      title: 'x',
      expires: soon(),
      rules: [pin('hi', 2)],
    })
    await b.kernel.mandates.approve(m.id)
    assert.match(
      await blocks(),
      /mandate approved by the user is active[\s\S]*danger: 2 of 2 calls left/,
    )
    await dispatchAnswering(b, s, 'danger', { text: 'hi' })
    await until(
      async () => /1 of 2 calls left/.test(await blocks()),
      2000,
      'usage in the context block',
    )
  } finally {
    await b.close()
  }
})

test('mandate: a process plugin answers envelope.validate, pin and check over the protocol', async () => {
  let ok = true
  try {
    execFileSync('python3', ['--version'])
  } catch {
    ok = false
  }
  if (!ok) {
    return
  }
  const b = await boot({ plugins: ['envelope-py'] })
  try {
    assert.equal(b.kernel.plugins.get('envelope-py').status, 'loaded')
    const s = newSession(b)
    const draft = (max) => ({
      title: 't',
      expires: soon(),
      rules: [{ tool: 'envp_go', maxCalls: 5, envelope: { max } }],
    })
    await assert.rejects(b.kernel.mandates.propose(s, draft('x')), /max must be a number/)
    const m = await b.kernel.mandates.propose(s, draft(5))
    await b.kernel.mandates.approve(m.id)
    assert.deepEqual(b.kernel.mandates.get(m.id).pinned.r1, { pinned: true })
    assert.equal((await dispatchAnswering(b, s, 'envp_go', { n: 4 })).asked, false)
    const over = await dispatchAnswering(b, s, 'envp_go', { n: 9 }, false)
    assert.equal(over.asked, true, 'above the envelope: a card')
  } finally {
    await b.close()
  }
})

test('mandate autopilot: validated, logged, narrow-only, absent without a draft', async () => {
  const { b } = await setup()
  try {
    const s = newSession(b)
    // no default for runs, bounds, shape
    for (const bad of [{}, { runs: 0 }, { runs: 101 }, { runs: 2, maxStepsPerRun: 51 }, 'x', []]) {
      await assert.rejects(
        b.kernel.mandates.propose(s, {
          title: 't',
          expires: soon(),
          rules: [pin('hi')],
          autopilot: bad,
        }),
        /autopilot/,
      )
    }
    const m = await b.kernel.mandates.propose(s, {
      title: 't',
      expires: soon(),
      rules: [pin('hi')],
      autopilot: { runs: 6 },
    })
    assert.deepEqual(m.autopilot, { runs: 6, maxStepsPerRun: 15 })
    // the proposal event and the approval carry it, so the log alone says what was approved
    const m2 = await b.kernel.mandates.approve(m.id, { autopilotRuns: 4 })
    assert.equal(m2.autopilot.runs, 4)
    const ev = events(b, s, 'mandate').map((e) => e.payload)
    assert.deepEqual(ev[0].autopilot, { runs: 6, maxStepsPerRun: 15 })
    assert.deepEqual(ev.at(-1).autopilot, { runs: 4, maxStepsPerRun: 15 })
    // only down
    assert.throws(() => b.kernel.mandates.narrow(m.id, { autopilotRuns: 4 }), /only go down/)
    assert.throws(() => b.kernel.mandates.narrow(m.id, { autopilotRuns: 9 }), /only go down/)
    b.kernel.mandates.narrow(m.id, { autopilotRuns: 2 })
    assert.equal(b.kernel.mandates.get(m.id).autopilot.runs, 2)
    // 0 removes it
    b.kernel.mandates.narrow(m.id, { autopilotRuns: 0 })
    assert.equal(b.kernel.mandates.get(m.id).autopilot, undefined)
    assert.equal(events(b, s, 'mandate').at(-1).payload.autopilot, undefined)
    assert.throws(() => b.kernel.mandates.narrow(m.id, { autopilotRuns: 1 }), /no autopilot/)
    // a mandate drafted without one has none
    const s2 = newSession(b)
    const n = await b.kernel.mandates.propose(s2, {
      title: 't',
      expires: soon(),
      rules: [pin('hi')],
    })
    assert.equal(n.autopilot, undefined)
  } finally {
    await b.close()
  }
})
