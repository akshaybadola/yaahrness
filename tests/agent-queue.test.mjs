/**
 * Agent loop: messages sent while a run is active (queue + steering), taking a queued message back,
 * resending stored images by reference, and runs that keep going after the client disconnects.
 *
 * Example:
 *   REPO=$PWD node --test tests/agent-queue.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { boot, newSession, events, until } from './helpers.mjs'
import { render } from '../plugins/agent-loop/render.ts'

const P = ['fake-llm', 'agent-loop', 'approvals']
/** POST a message to the agent loop. */
const send = (b, s, body) => b.api('POST', `/agent-loop/sessions/${s}/message`, body)
/** The agent loop's run status of a session. */
const status = async (b, s) => (await b.api('GET', `/agent-loop/sessions/${s}/status`)).json
/** Wait until the session's run has finished. */
const finished = (b, s) => until(async () => !(await status(b, s)).running, 5000, 'run to finish')
/** A scripted model reply that calls one tool. */
const tc = (id, name) => ({ toolCalls: [{ id, name, arguments: '{}' }] })

test('queue: 409 without queue flag; queued message joins the run after the current tool step', async () => {
  const b = await boot({ plugins: P })
  try {
    let release
    const gate = new Promise((r) => (release = r))
    b.kernel.tools.register(
      { name: 'slow', description: 'd', tier: 'READ', run: async () => (await gate, 'R') },
      'test',
    )
    const s = newSession(b)
    globalThis.__llm.script.push(tc('c1', 'slow'), { content: 'saw it' })
    await send(b, s, { text: 'go', settings: { tools: 'auto' } })
    await until(() => events(b, s, 'tool_call').length, 3000, 'tool call')
    assert.equal((await send(b, s, { text: 'nope' })).status, 409)
    const q = await send(b, s, { text: 'also check X', queue: true })
    assert.equal(q.status, 202)
    assert.equal(q.json.queued, true)
    assert.deepEqual(
      (await status(b, s)).queued.map((x) => x.text),
      ['also check X'],
    )
    release()
    await finished(b, s)
    const users = events(b, s, 'user')
    assert.equal(users.length, 2)
    assert.equal(users[1].payload.steer, true)
    // logged after the tool result, before the second model call, which saw it
    assert.ok(users[1].seq > events(b, s, 'tool_result')[0].seq)
    const second = globalThis.__llm.requests[1].messages
    assert.equal(second.at(-1).content, 'also check X')
    assert.equal(globalThis.__llm.requests.length, 2) // one run, no extra
    assert.deepEqual((await status(b, s)).queued, [])
  } finally {
    await b.close()
  }
})

test('queue: message queued during the final reply starts the next run; DELETE takes one back', async () => {
  const b = await boot({ plugins: P })
  try {
    const s = newSession(b)
    globalThis.__llm.script.push({ wait: 300, content: 'first' }, { content: 'second' })
    await send(b, s, { text: 'one' })
    await until(async () => (await status(b, s)).running, 2000, 'running')
    const keep = await send(b, s, { text: 'two', queue: true })
    const drop = await send(b, s, { text: 'oops', queue: true })
    const del = await b.api('DELETE', `/agent-loop/sessions/${s}/queue/${drop.json.id}`)
    assert.equal(del.status, 200)
    assert.equal(del.json.text, 'oops')
    assert.equal(
      (await b.api('DELETE', `/agent-loop/sessions/${s}/queue/${drop.json.id}`)).status,
      404,
    )
    assert.equal(keep.status, 202)
    await until(() => events(b, s, 'assistant').length === 2, 5000, 'second reply')
    await finished(b, s)
    const users = events(b, s, 'user')
    assert.deepEqual(
      users.map((u) => u.payload.text),
      ['one', 'two'],
    )
    assert.equal(users[1].payload.steer, undefined) // a new turn, not a steer
    assert.equal(events(b, s, 'assistant').at(-1).payload.text, 'second')
  } finally {
    await b.close()
  }
})

test('message: images can be resent by blob reference; unknown refs are rejected', async () => {
  const b = await boot({ plugins: P })
  try {
    const s = newSession(b)
    const png = 'data:image/png;base64,iVBORw0KGgo='
    await send(b, s, { text: 'look', images: [png] })
    await finished(b, s)
    const ref = events(b, s, 'user')[0].payload.images[0]
    assert.match(ref.blob, /^[a-f0-9]{64}$/)
    const s2 = newSession(b)
    assert.equal((await send(b, s2, { text: 'again', images: [ref] })).status, 202)
    await finished(b, s2)
    assert.deepEqual(events(b, s2, 'user')[0].payload.images, [ref])
    const bad = { blob: 'f'.repeat(64), mime: 'image/png' }
    assert.notEqual((await send(b, s2, { text: 'x', images: [bad] })).status, 202)
  } finally {
    await b.close()
  }
})

test('run keeps going when the client stream disconnects (tab closed)', async () => {
  const b = await boot({ plugins: P })
  try {
    const s = newSession(b)
    globalThis.__llm.script.push({ wait: 300, content: 'finished anyway' })
    const ctl = new AbortController()
    const res = await b.fetch(`${b.base}/sessions/${s}/stream?since=0`, { signal: ctl.signal })
    assert.equal(res.status, 200)
    await send(b, s, { text: 'long task' })
    ctl.abort() // the browser tab goes away mid-run
    await finished(b, s)
    assert.equal(events(b, s, 'assistant').at(-1).payload.text, 'finished anyway')
  } finally {
    await b.close()
  }
})

test('render: a steer message keeps the tool loop thinking blocks', () => {
  const ev = (seq, kind, payload) => ({ seq, kind, payload })
  const blocks = [{ type: 'thinking', thinking: 't', signature: 's' }]
  const log = [
    ev(1, 'user', { text: 'go' }),
    ev(2, 'assistant', {
      text: '',
      tool_calls: [{ id: 'c', name: 'f', args: {} }],
      thinking_blocks: blocks,
    }),
    ev(3, 'tool_result', { call_id: 'c', ok: true, content: 'r' }),
    ev(4, 'user', { text: 'and X', steer: true }),
  ]
  assert.deepEqual(render(log)[1].thinking_blocks, blocks)
  log[3].payload.steer = undefined // a new turn drops them
  assert.equal(render(log)[1].thinking_blocks, undefined)
})

test('ui-web search: finds sessions by message text and title, needs the token', async () => {
  const b = await boot({ plugins: ['ui-web'] })
  try {
    const a = newSession(b, 'Kernel notes')
    const c = newSession(b, 'Other')
    b.kernel.store.open(a).append('user', { text: 'how does the Projection Pursuit index work' })
    b.kernel.store.open(c).append('assistant', { text: 'unrelated answer' })
    const r = await b.api('GET', '/ui-web/search?q=projection%20pursuit')
    assert.equal(r.status, 200)
    assert.deepEqual(
      r.json.results.map((x) => x.id),
      [a],
    )
    assert.match(r.json.results[0].hits[0].snippet, /Projection Pursuit/)
    assert.equal((await b.api('GET', '/ui-web/search?q=kernel')).json.results[0].id, a)
    assert.equal((await b.api('GET', '/ui-web/search?q=x', undefined, { token: '' })).status, 403)
  } finally {
    await b.close()
  }
})

test('queue: interrupt stops the current step; queued messages (oldest first) start a new run', async () => {
  const b = await boot({ plugins: P })
  try {
    b.kernel.tools.register(
      {
        name: 'forever',
        description: 'd',
        tier: 'READ',
        run: (args, ctx) =>
          new Promise((_, reject) =>
            ctx.signal.addEventListener('abort', () => reject(new Error('aborted'))),
          ),
      },
      'test',
    )
    const s = newSession(b)
    globalThis.__llm.script.push(tc('c1', 'forever'), { content: 'got both' })
    await send(b, s, { text: 'go', settings: { tools: 'auto' } })
    await until(() => events(b, s, 'tool_call').length, 3000, 'tool call')
    await send(b, s, { text: 'earlier', queue: true })
    const now = await send(b, s, { text: 'now', interrupt: true })
    assert.equal(now.status, 202)
    assert.equal(now.json.interrupted, true)
    await until(
      () => events(b, s, 'assistant').some((e) => e.payload.text === 'got both'),
      5000,
      'reply',
    )
    await finished(b, s)
    assert.deepEqual(
      events(b, s, 'user').map((u) => u.payload.text),
      ['go', 'earlier', 'now'],
    )
    const last = globalThis.__llm.requests.at(-1).messages.filter((m) => m.role === 'user')
    assert.deepEqual(
      last.slice(-2).map((m) => m.content),
      ['earlier', 'now'],
    )
    assert.deepEqual((await status(b, s)).queued, [])
  } finally {
    await b.close()
  }
})
