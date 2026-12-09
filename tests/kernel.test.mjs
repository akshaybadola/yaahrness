/**
 * Kernel tests: dispatcher (validation, policies, approvals, truncation, abort), plugin loading
 * (order, rollback, services, lifecycle), context and recovery of interrupted sessions.
 *
 * Example:
 *   REPO=$PWD node --test tests/kernel.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { boot, newSession, events, until, wait, allowAll } from './helpers.mjs'

/** Register a test tool owned by "test". */
const reg = (b, spec) => b.kernel.tools.register({ description: 'd', ...spec }, 'test')
/** Dispatch a tool call with a random id. */
const call = (b, s, name, args = {}, id = 'c' + Math.random().toString(36).slice(2, 6), opts) =>
  b.kernel.tools.dispatch(s, { id, name, args }, opts)

test('dispatcher: READ runs; log has call then result; unknown tool and bad args are results, not throws', async () => {
  const b = await boot()
  try {
    reg(b, {
      name: 'echo',
      tier: 'READ',
      parameters: { type: 'object', required: ['t'], properties: { t: { type: 'string' } } },
      run: ({ t }) => t,
    })
    const s = newSession(b)
    assert.equal((await call(b, s, 'echo', { t: 'hi' })).content, 'hi')
    assert.equal((await call(b, s, 'echo', {})).ok, false)
    assert.match((await call(b, s, 'nope')).content, /Unknown tool/)
    const ks = events(b, s)
      .map((e) => e.kind)
      .filter((k) => k.startsWith('tool'))
    assert.deepEqual(ks, [
      'tool_call',
      'tool_result',
      'tool_call',
      'tool_result',
      'tool_call',
      'tool_result',
    ])
  } finally {
    await b.close()
  }
})

test('dispatcher: APPROVE tier always pauses, even when every policy allows; deny and approve both resolve', async () => {
  const b = await boot()
  try {
    b.kernel.tools.addPolicy({ id: 'yes', check: () => ({ allow: 'everything' }) })
    let ran = 0
    reg(b, {
      name: 'danger',
      tier: 'APPROVE',
      run: () => {
        ran++
        return 'did it'
      },
    })
    const s = newSession(b)
    const p = call(b, s, 'danger', {}, 'a1')
    await until(() => events(b, s, 'approval_request').length, 2000, 'approval_request')
    assert.equal(ran, 0)
    assert.ok(b.kernel.tools.resolveApproval(s, 'a1', { granted: false, reason: 'no' }))
    const r = await p
    assert.equal(r.denied, true)
    assert.equal(ran, 0)
    const p2 = call(b, s, 'danger', {}, 'a2')
    await until(() => b.kernel.tools.pending.has(`${s}:a2`), 2000)
    b.kernel.tools.resolveApproval(s, 'a2', { granted: true })
    assert.equal((await p2).content, 'did it')
    assert.equal(ran, 1)
  } finally {
    await b.close()
  }
})

test('dispatcher: ACT fails closed: no policy (or no opinion) means a human must approve', async () => {
  const b = await boot()
  try {
    let ran = 0
    reg(b, { name: 'act1', tier: 'ACT', run: () => ++ran })
    const s = newSession(b)
    b.kernel.tools.policies = [] // e.g. the approvals plugin is disabled or failed to load
    const p = call(b, s, 'act1', {}, 'x1')
    await until(() => events(b, s, 'approval_request').length, 2000, 'approval_request')
    assert.match(events(b, s, 'approval_request')[0].payload.reason, /no policy allowed it/)
    assert.equal(ran, 0)
    b.kernel.tools.resolveApproval(s, 'x1', { granted: false })
    assert.equal((await p).denied, true)

    b.kernel.tools.addPolicy({ id: 'shrug', check: () => undefined })
    b.kernel.tools.addPolicy({ id: 'legacy-string', check: () => 'allow' }) // not an explicit allow
    const p2 = call(b, s, 'act1', {}, 'x2')
    await until(() => b.kernel.tools.pending.has(`${s}:x2`), 2000, 'still waits')
    b.kernel.tools.resolveApproval(s, 'x2', { granted: false })
    await p2

    b.kernel.tools.addPolicy({ id: 'ok', check: () => ({ allow: 'fine' }) })
    assert.equal((await call(b, s, 'act1', {}, 'x3')).ok, true)
    assert.equal(ran, 1)
    b.kernel.tools.addPolicy({ id: 'ask', check: () => ({ approve: 'ask anyway' }) })
    const p4 = call(b, s, 'act1', {}, 'x4')
    await until(() => b.kernel.tools.pending.has(`${s}:x4`), 2000, 'approve beats allow')
    b.kernel.tools.resolveApproval(s, 'x4', { granted: false })
    await p4
  } finally {
    await b.close()
  }
})

test('dispatcher: policy deny wins; throwing policy denies; abort while waiting for approval cancels', async () => {
  const b = await boot()
  try {
    reg(b, { name: 'act', tier: 'ACT', run: () => 'ran' })
    const s = newSession(b)
    b.kernel.tools.addPolicy({ id: 'ask', check: () => ({ approve: 'x' }) })
    b.kernel.tools.addPolicy({
      id: 'deny',
      check: ({ call }) => (call.id === 'd1' ? { deny: 'nope' } : 'allow'),
    })
    assert.match((await call(b, s, 'act', {}, 'd1')).content, /Denied by policy "deny"/)
    const ac = new AbortController()
    const p = call(b, s, 'act', {}, 'ab1', { signal: ac.signal })
    await until(() => b.kernel.tools.pending.size, 2000)
    ac.abort()
    const r = await p
    assert.equal(r.aborted, true)
    allowAll(b)
    b.kernel.tools.addPolicy({
      id: 'boom',
      check: () => {
        throw new Error('bug')
      },
    })
    const r2 = await call(b, s, 'act')
    assert.equal(r2.ok, false)
    assert.equal(r2.denied, true)
  } finally {
    await b.close()
  }
})

test('dispatcher: big output truncated into a blob; tool abort via signal; thrown errors become results', async () => {
  const b = await boot()
  try {
    reg(b, { name: 'big', tier: 'READ', run: () => 'x'.repeat(40000) })
    reg(b, {
      name: 'slow',
      tier: 'READ',
      run: (a, ctx) =>
        new Promise((res, rej) =>
          ctx.signal.addEventListener('abort', () => rej(new Error('aborted'))),
        ),
    })
    reg(b, {
      name: 'throws',
      tier: 'READ',
      run: () => {
        throw new Error('kaput')
      },
    })
    const s = newSession(b)
    const r = await call(b, s, 'big')
    assert.ok(r.truncated && r.content.length < 17000)
    assert.equal(b.kernel.blobs.get(r.full_ref).length, 40000)
    const ac = new AbortController()
    const p = call(b, s, 'slow', {}, 's1', { signal: ac.signal })
    await wait(30)
    ac.abort()
    assert.equal((await p).aborted, true)
    assert.match((await call(b, s, 'throws')).content, /kaput/)
  } finally {
    await b.close()
  }
})

test('dispatcher: tool timeoutMs aborts', async () => {
  const b = await boot()
  try {
    reg(b, {
      name: 'hang',
      tier: 'READ',
      timeoutMs: 50,
      run: (a, ctx) =>
        new Promise((res, rej) => ctx.signal.addEventListener('abort', () => rej(new Error('t')))),
    })
    assert.equal((await call(b, newSession(b), 'hang')).aborted, true)
  } finally {
    await b.close()
  }
})

test('recover: dangling tool_call is closed with an interrupted result at start', async () => {
  const b = await boot()
  try {
    const s = newSession(b)
    b.kernel.store.open(s).append('tool_call', { call_id: 'z', name: 'x', args: {} })
    b.kernel.recover()
    const r = events(b, s, 'tool_result').at(-1)
    assert.equal(r.payload.call_id, 'z')
    assert.equal(r.payload.interrupted, true)
  } finally {
    await b.close()
  }
})

test('loader: requires missing -> failed; failing setup is rolled back completely; topological order; disabled', async () => {
  const b = await boot({ plugins: ['bad-setup', 'needs-x', 'fake-llm', 'agent-loop'] })
  try {
    const st = (id) => b.kernel.plugins.get(id)
    assert.equal(st('bad-setup').status, 'failed')
    assert.match(st('bad-setup').error, /boom/)
    assert.equal(st('needs-x').status, 'failed')
    assert.match(st('needs-x').error, /nonexistent/)
    assert.equal(
      st('agent-loop').status,
      'loaded',
      'agent-loop loads after fake-llm although listed after? order independent',
    )
    assert.equal(b.kernel.tools.get('bad_tool'), undefined)
    assert.ok(!b.kernel.services.has('badsvc'))
    assert.ok(!b.kernel.routes.some((r) => r.plugin === 'bad-setup'))
    assert.ok(!b.kernel.tools.policies.some((p) => p.id === 'bad'))
    assert.ok(!b.kernel.subs.some((s) => s.plugin === 'bad-setup'))
    assert.equal(st('llm').status, 'disabled')
  } finally {
    await b.close()
  }
})

test('loader: reserved plugin id cannot mount routes; manifest provides must be honoured', async () => {
  const b = await boot()
  try {
    // undeclared capabilities are denied by default: each API gets a manifest
    const routes = { manifest: { capabilities: { http: { routes: true } } } }
    assert.throws(
      () => b.kernel.api('sessions', routes).http.route('GET', '/x', () => {}),
      /reserved/,
    )
    assert.throws(
      () => b.kernel.api('p', { manifest: { capabilities: {} } }).http.mountRoot(() => {}),
      /http:root/,
    )
    const provider = {
      manifest: { provides: ['svc'], capabilities: { tools: { register: ['*'] } } },
    }
    const k = b.kernel.api('p1', provider)
    k.services.provide('svc', {})
    assert.throws(
      () => b.kernel.api('p2', provider).services.provide('svc', {}),
      /already provided/,
    )
    assert.throws(() => k.tools.register({ name: 'bad name', run() {} }), /invalid tool name/)
    assert.throws(() => k.tools.register({ name: 'ok', tier: 'ROOT', run() {} }), /tier/)
  } finally {
    await b.close()
  }
})

test('subscribers run after persist, errors are contained; ephemeral events are not persisted', async () => {
  const b = await boot()
  try {
    const k = b.kernel.api('t', {
      manifest: {
        capabilities: {
          events: { subscribe: ['note'], append: ['note'], emit: ['progress'] },
          sessions: ['all'],
          inspect: ['ephemeral'],
        },
      },
    })
    const seen = []
    k.events.on('note', (e) => seen.push(e.payload.n))
    k.events.on('note', () => {
      throw new Error('bad subscriber')
    })
    const eph = []
    k.events.onEphemeral((e) => eph.push(e))
    const s = newSession(b)
    k.log.append(s, 'note', { n: 1 })
    k.events.emit(s, 'progress', { x: 1 })
    await until(() => seen.length, 1000)
    assert.deepEqual(seen, [1])
    assert.equal(eph.length, 1)
    assert.ok(!events(b, s).some((e) => e.kind === 'progress'))
  } finally {
    await b.close()
  }
})
