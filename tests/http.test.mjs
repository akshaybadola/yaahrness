/**
 * HTTP API tests: request guard (Host/Origin/token), sessions, SSE, blobs, assets, file serving and
 * approvals through the real handler.
 *
 * Example:
 *   REPO=$PWD node --test tests/http.test.mjs
 */
import test from 'node:test'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import assert from 'node:assert/strict'
import { boot, newSession, until } from './helpers.mjs'

const REPO = process.env.REPO || process.cwd()

const P = ['fake-llm', 'agent-loop', 'approvals', 'ui-web']

test('guard: bad Host, cross origin, cross-site refused; token required for writes and changes per start', async () => {
  const b = await boot({ plugins: P })
  try {
    const u = new URL(b.base)
    const raw = (headers, method = 'GET', p = '/hello') =>
      new Promise((res, rej) => {
        const q = http.request(
          { host: u.hostname, port: u.port, path: p, method, headers },
          (r) => {
            r.resume()
            res({ status: r.statusCode })
          },
        )
        q.on('error', rej)
        q.end()
      })
    assert.equal((await raw({})).status, 200)
    assert.equal((await raw({ host: 'evil.example' })).status, 403)
    assert.equal((await raw({ origin: 'http://evil.example' })).status, 403)
    assert.equal((await raw({ 'sec-fetch-site': 'cross-site' })).status, 403)
    assert.equal((await b.api('POST', '/sessions', { title: 'x' }, { token: '' })).status, 403)
    assert.equal((await b.api('POST', '/sessions', { title: 'x' }, { token: 'wrong' })).status, 403)
    assert.equal((await b.api('POST', '/sessions', { title: 'x' })).status, 200)
  } finally {
    await b.close()
  }
})

test('hello lists plugins with contributions, tools and services', async () => {
  const b = await boot({ plugins: P })
  try {
    const h = (await b.api('GET', '/hello')).json
    assert.equal(h.token, undefined, '/hello never hands out the token')
    assert.ok(h.authenticated && h.plugins.find((p) => p.id === 'agent-loop').status === 'loaded')
    assert.ok(
      h.plugins
        .find((p) => p.id === 'agent-loop')
        .contributions.routes.includes('POST /api/agent-loop/sessions/:id/message'),
    )
    assert.ok(
      h.services.includes('llm') ||
        h.services.some?.((s) => s.name === 'llm') ||
        JSON.stringify(h.services).includes('llm'),
    )
  } finally {
    await b.close()
  }
})

test('sessions CRUD, rename, events, raw log, fork, delete refuses sessions with forks', async () => {
  const b = await boot({ plugins: P })
  try {
    const id = (await b.api('POST', '/sessions', { title: 'A' })).json.id
    await b.api('POST', `/sessions/${id}/title`, { title: 'B' })
    assert.equal((await b.api('GET', `/sessions/${id}`)).json.title, 'B')
    const st = b.kernel.store.open(id)
    const e = st.append('user', { text: 'hi' })
    assert.equal(
      (await b.api('GET', `/sessions/${id}/events?since=${e.seq - 1}`)).json.events.length,
      1,
    )
    assert.match(
      (await b.api('GET', `/sessions/${id}/log`)).text.split('\n')[0],
      /"kind":"session"/,
    )
    const f = (await b.api('POST', `/sessions/${id}/fork`, { at: e.seq })).json.id
    assert.equal((await b.api('DELETE', `/sessions/${id}`)).status, 409)
    assert.equal((await b.api('DELETE', `/sessions/${f}`)).status, 200)
    assert.equal((await b.api('DELETE', `/sessions/${id}`)).status, 200)
    assert.equal((await b.api('GET', `/sessions/${id}`)).status, 404)
    assert.equal((await b.api('GET', '/sessions/..%2f..%2fetc')).status, 404)
  } finally {
    await b.close()
  }
})

test('SSE: replay from since, live events, ephemeral events, Last-Event-ID', async () => {
  const b = await boot({ plugins: P })
  try {
    const s = newSession(b)
    const st = b.kernel.store.open(s)
    st.append('user', { text: 'one' })
    const ac = new AbortController()
    const r = await b.fetch(`${b.base}/sessions/${s}/stream?since=0`, { signal: ac.signal })
    const seen = []
    const dec = new TextDecoder()
    let buf = ''
    /** Collect the SSE frames from the response body into `seen`. */
    async function collect() {
      try {
        for await (const c of r.body) {
          buf += dec.decode(c)
          let i
          while ((i = buf.indexOf('\n\n')) >= 0) {
            seen.push(buf.slice(0, i))
            buf = buf.slice(i + 2)
          }
        }
      } catch {
        // the test aborts the request when it is done
      }
    }
    collect()
    await until(() => seen.some((x) => x.includes('"one"')), 2000, 'replay')
    st.append('assistant', { text: 'two' })
    b.kernel.emit(s, 'delta', { text: 'x' })
    await until(
      () =>
        seen.some((x) => x.includes('"two"')) && seen.some((x) => x.includes('event: ephemeral')),
      2000,
      'live',
    )
    ac.abort()
    const r2 = await b
      .fetch(`${b.base}/sessions/${s}/stream`, {
        headers: { 'last-event-id': String(st.lastSeq) },
        signal: AbortSignal.timeout(300),
      })
      .catch(() => null)
    assert.ok(r2 === null || r2.status === 200)
  } finally {
    await b.close()
  }
})

test('approvals route: 404 when nothing is pending, token required', async () => {
  const b = await boot({ plugins: P })
  try {
    const s = newSession(b)
    assert.equal(
      (await b.api('POST', '/approvals/nope', { session: s, granted: true })).status,
      404,
    )
    assert.equal(
      (await b.api('POST', '/approvals/nope', { session: s, granted: true }, { token: '' })).status,
      403,
    )
  } finally {
    await b.close()
  }
})

test('blobs: sha validated, image mimes only echoed, CSP sandbox, token', async () => {
  const b = await boot({ plugins: P })
  try {
    const ref = b.kernel.blobs.putDataUrl('data:image/png;base64,iVBORw0KGgo=')
    const u = (m) => `/blobs/${ref.blob}?mime=${encodeURIComponent(m)}&token=${b.kernel.token}`
    const ok = await b.api('GET', u('image/png'))
    assert.equal(ok.status, 200)
    assert.equal(ok.headers.get('content-type'), 'image/png')
    assert.equal(
      (await b.api('GET', u('text/html'))).headers.get('content-type'),
      'application/octet-stream',
    )
    assert.equal((await b.api('GET', `/blobs/${ref.blob}`, null, { token: '' })).status, 403)
    assert.equal(
      (await b.api('GET', `/blobs/..%2f..%2fetc%2fpasswd?token=${b.kernel.token}`)).status,
      404,
    )
  } finally {
    await b.close()
  }
})

test('assets + contributions: plugin browser modules are served, traversal is not', async () => {
  const b = await boot({ plugins: [...P, 'sandbox-egress', 'sandbox-podman'], stub: true })
  try {
    const c = (await b.api('GET', '/contributions?point=ui.renderer')).json
    const item = (c.items || c.contributions || c).find?.((x) => (x.data || x).kind === 'x.egress')
    assert.ok(item, JSON.stringify(c))
    assert.equal((item.data || item).module, 'egress-event.ts')
    const mod = await b.api('GET', '/assets/sandbox-egress/egress-event.ts')
    assert.equal(mod.status, 200)
    assert.match(mod.headers.get('content-type'), /^text\/javascript/)
    assert.doesNotMatch(mod.text, /import type|: HTMLElement/) // served type-stripped
    assert.equal((await b.api('GET', '/assets/sandbox-egress/..%2findex.ts')).status >= 400, true)
    assert.equal((await b.api('GET', '/assets/sandbox-egress/..%2findex.js')).status >= 400, true)
    assert.equal(
      (await b.api('GET', '/assets/sandbox-egress/forwarder%2fforward.py')).status >= 400,
      true,
    )
    assert.equal((await b.api('GET', '/assets/nope/x.js')).status, 404)
  } finally {
    await b.close()
  }
})

test('ui-web import turns old localStorage chats into sessions (images -> blobs)', async () => {
  const b = await boot({ plugins: P })
  try {
    const conv = {
      id: 'old1',
      title: 'Old chat',
      messages: [
        { role: 'user', content: 'hello', images: ['data:image/png;base64,iVBORw0KGgo='] },
        { role: 'assistant', content: 'hi there', reasoning: 'thinking' },
      ],
    }
    const r = await b.api('POST', '/ui-web/import', { conversations: [conv] })
    assert.equal(r.status, 200, r.text)
    const id = r.json.ids?.[0] || r.json.sessions?.[0]?.id || r.json.imported?.[0]
    const st = b.kernel.store.open(id)
    assert.ok(st, r.text)
    assert.equal(st.title, 'Old chat')
    const ev = st.readAll()
    assert.equal(ev.find((e) => e.kind === 'user').payload.text, 'hello')
    assert.ok(ev.find((e) => e.kind === 'user').payload.images[0].blob)
    assert.equal(ev.find((e) => e.kind === 'assistant').payload.text, 'hi there')
    assert.equal((await b.api('POST', '/ui-web/import', { conversations: 'x' })).status, 400)
  } finally {
    await b.close()
  }
})

test('archive: move to sessions/archive, list, restore, forks, delete for good', async () => {
  const b = await boot({ plugins: [] })
  try {
    const hooks = []
    b.kernel.lifecycle.set('session.archived', [{ plugin: 't', fn: (id) => hooks.push(['a', id]) }])
    b.kernel.lifecycle.set('session.restored', [{ plugin: 't', fn: (id) => hooks.push(['r', id]) }])
    b.kernel.lifecycle.set('session.deleted', [{ plugin: 't', fn: (id) => hooks.push(['d', id]) }])
    const id = (await b.api('POST', '/sessions', { title: 'keep me' })).json.id
    const e = b.kernel.store.open(id).append('user', { text: 'hi' }, { actor: 'user' })
    const f = (await b.api('POST', `/sessions/${id}/fork`, { at: e.seq })).json.id
    const dir = path.join(b.home, 'sessions')
    assert.equal((await b.api('POST', `/sessions/${id}/archive`)).status, 409) // live fork
    assert.equal((await b.api('POST', `/sessions/${f}/archive`)).status, 200)
    assert.equal((await b.api('POST', `/sessions/${id}/archive`)).status, 200)
    assert.ok(fs.existsSync(path.join(dir, 'archive', `${id}.jsonl`)))
    assert.ok(!fs.existsSync(path.join(dir, `${id}.jsonl`)))
    assert.equal((await b.api('GET', `/sessions/${id}`)).status, 404)
    assert.ok(!(await b.api('GET', '/sessions')).json.sessions.some((s) => s.id === id))
    const arch = (await b.api('GET', '/archive')).json.sessions
    assert.deepEqual(arch.map((s) => s.id).sort(), [id, f].sort())
    assert.equal(arch.find((s) => s.id === id).title, 'keep me')
    assert.equal(
      (await b.api('POST', '/archive/x/restore', undefined, { token: 'bad' })).status,
      403,
    )
    assert.equal((await b.api('POST', `/archive/${f}/restore`)).status, 409) // parent archived
    assert.equal((await b.api('DELETE', `/archive/${id}`)).status, 409) // archived fork needs it
    assert.equal((await b.api('POST', `/archive/${id}/restore`)).status, 200)
    assert.equal((await b.api('POST', `/archive/${f}/restore`)).status, 200)
    assert.equal(b.kernel.store.open(f).readAll().at(-1).payload.text, 'hi') // fork prefix intact
    assert.equal((await b.api('POST', `/sessions/${f}/archive`)).status, 200)
    assert.equal((await b.api('DELETE', `/archive/${f}`)).status, 200)
    assert.equal((await b.api('DELETE', `/archive/${f}`)).status, 404)
    assert.deepEqual((await b.api('GET', '/archive')).json.sessions, [])
    assert.deepEqual(hooks, [
      ['a', f],
      ['a', id],
      ['r', id],
      ['r', f],
      ['a', f],
      ['d', f],
    ])
  } finally {
    await b.close()
  }
})

test('standalone server: a malformed %-escape in a page path is a 400, not the end of the server', async () => {
  const { spawn } = await import('node:child_process')
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'serve-'))
  const port = 20000 + Math.floor(Math.random() * 20000)
  const child = spawn(process.execPath, [path.join(REPO, 'kernel/serve.ts')], {
    cwd: REPO,
    env: { ...process.env, HARNESS_HOME: home, PORT: String(port), HARNESS_PLUGINS: 'ui-web' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  try {
    const base = `http://127.0.0.1:${port}`
    const up = async () => {
      for (let i = 0; i < 100; i++) {
        try {
          return await fetch(`${base}/api/hello`)
        } catch {
          await new Promise((r) => setTimeout(r, 100))
        }
      }
      throw new Error('server did not start')
    }
    await up()
    // unauthenticated: one request used to throw URIError out of the request handler
    assert.equal((await fetch(`${base}/%E0%A4%A`)).status, 400)
    assert.equal((await fetch(`${base}/api/hello`)).status, 200, 'still serving')
  } finally {
    child.kill()
  }
})
