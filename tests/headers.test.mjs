/**
 * Browser-side boundaries of the kernel (security review 03): default security headers on every
 * answer (CSP without remote images, frame and sniffing rules), the sign-in cookie is not the API
 * token (K-4), out-of-process routes see no credentials (K-4) and cannot serve pages into the app
 * origin (K-21), provider `usage` is numbers only and the trajectory viewer escapes (K-3).
 *
 * Example:
 *   REPO=$PWD node --test tests/headers.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { boot, REPO } from './helpers.mjs'

test('every API answer carries the app CSP and frame rules', async () => {
  const b = await boot({ plugins: [] })
  try {
    const r = await b.api('GET', '/hello')
    const csp = r.headers.get('content-security-policy')
    assert.match(csp, /script-src 'self'/)
    assert.match(csp, /img-src 'self' data: blob:/, 'no remote images (K-9)')
    assert.match(csp, /frame-ancestors 'self'/)
    assert.equal(r.headers.get('x-frame-options'), 'SAMEORIGIN')
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff')
  } finally {
    await b.close()
  }
})

test('K-4: the cookie is an HMAC of the token, and the token is no cookie', async () => {
  const { createAuth, cookieValue } = await import('../kernel/auth.ts')
  const a = createAuth({ token: 'a'.repeat(48) })
  const set = a.setCookie()
  assert.ok(!set.includes(a.token), 'the token itself is not in Set-Cookie')
  assert.ok(set.includes(cookieValue(a.token)))
  const name = set.split('=')[0]
  assert.equal(a.fromCookie({ headers: { cookie: `${name}=${cookieValue(a.token)}` } }), true)
  assert.equal(a.fromCookie({ headers: { cookie: `${name}=${a.token}` } }), false)
})

test('K-4, K-21: hosted routes get no credentials and cannot serve pages', async () => {
  const b = await boot({ plugins: ['host-demo'], config: { plugins: { trusted: [] } } })
  try {
    assert.equal(b.kernel.plugins.get('host-demo').mode, 'host:host-demo')
    const seen = (
      await b.api('GET', '/host-demo/seen-headers', undefined, {
        headers: { cookie: 'harness-x=secret', authorization: 'Bearer y', range: 'bytes=0-1' },
      })
    ).json
    assert.equal(seen.range, 'bytes=0-1')
    for (const h of ['cookie', 'authorization', 'x-harness-token', 'x-harness-request']) {
      assert.equal(seen[h], undefined, `${h} reached the plugin`)
    }
    const page = await b.api('GET', '/host-demo/page')
    assert.match(page.headers.get('content-type'), /^text\/plain/)
    assert.match(page.headers.get('content-security-policy'), /^sandbox/)
    assert.equal(page.headers.get('set-cookie'), null)
    assert.equal(page.headers.get('service-worker-allowed'), null)
    assert.equal(page.headers.get('cache-control'), 'no-store', 'harmless headers pass')
  } finally {
    await b.close()
  }
})

test('K-21: remoteAnswerHeaders keeps pages only for the harness own plugins', async () => {
  const { remoteAnswerHeaders } = await import('../kernel/headers.ts')
  const h = { 'Content-Type': 'text/html; charset=utf-8', Location: '//evil.example/' }
  const other = remoteAnswerHeaders(h)
  assert.match(other['content-type'], /^text\/plain/)
  assert.equal(other.location, undefined, 'no redirect off the origin')
  const own = remoteAnswerHeaders(h, { pages: true })
  assert.match(own['content-type'], /^text\/html/)
  assert.match(own['content-security-policy'], /script-src 'self'/)
  assert.equal(
    remoteAnswerHeaders({ 'content-type': 'application/pdf' })['content-type'],
    'application/pdf',
  )
  assert.equal(
    remoteAnswerHeaders({ 'content-type': 'image/svg+xml' })['content-type'],
    'text/plain; charset=utf-8',
  )
})

test('K-3: provider usage is numbers only; the trajectory viewer escapes and has a strict CSP', async () => {
  const { numbersOnly } = await import('../plugins/llm/index.ts')
  assert.deepEqual(
    numbersOnly({
      prompt_tokens: '<img src=x onerror=alert(1)>',
      completion_tokens: 3,
      prompt_tokens_details: { cached_tokens: 2, x: 'y' },
    }),
    { completion_tokens: 3, prompt_tokens_details: { cached_tokens: 2 } },
  )
  const html = fs.readFileSync(path.join(REPO, 'plugins/trajectory/ui/index.html'), 'utf8')
  assert.match(html, /const num = \(v\) => \{\s*const n = Number\(v\) \|\| 0/)
  assert.doesNotMatch(html, /\? st\.actor :/, 'actor is escaped')
  const b = await boot({ plugins: ['trajectory'] })
  try {
    const r = await b.api('GET', '/trajectory/')
    const csp = r.headers.get('content-security-policy')
    assert.match(csp, /script-src 'sha256-[A-Za-z0-9+/=]+'/)
    assert.doesNotMatch(csp, /unsafe-inline'[^;]*script|script-src[^;]*unsafe-inline/)
  } finally {
    await b.close()
  }
})
