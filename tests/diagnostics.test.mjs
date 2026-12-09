/**
 * Error descriptions, the logger, GET /logs, and the llm plugin's timeouts, retries and messages
 * against misbehaving local servers.
 *
 * Example:
 *   node --test tests/diagnostics.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describeError, wrapError } from '../kernel/errors.ts'
import { createLogger } from '../kernel/logger.js'
import { boot } from './helpers.mjs'

test('describeError walks the cause chain and adds a hint', () => {
  const inner = Object.assign(
    new Error('Connect Timeout Error (attempted address: api.x.com:443)'),
    {
      name: 'ConnectTimeoutError',
      code: 'UND_ERR_CONNECT_TIMEOUT',
    },
  )
  const e = new TypeError('fetch failed', { cause: inner })
  const d = describeError(e)
  assert.equal(d.code, 'UND_ERR_CONNECT_TIMEOUT')
  assert.match(d.message, /^fetch failed: Connect Timeout Error .* \[UND_ERR_CONNECT_TIMEOUT\]$/)
  assert.match(d.text, /caused by: ConnectTimeoutError/)
  assert.match(d.hint, /connectTimeoutMs/)
  const w = wrapError(e, 'POST https://api.x.com/v1/chat/completions (openai gpt-x)')
  assert.match(
    w.message,
    /^POST https:\/\/api\.x\.com.*fetch failed: Connect Timeout Error.* — no TCP\/TLS connection/,
  )
  assert.equal(w.cause, e)
  const sys = describeError(
    Object.assign(new Error('getaddrinfo ENOTFOUND nope.invalid'), {
      code: 'ENOTFOUND',
      syscall: 'getaddrinfo',
      hostname: 'nope.invalid',
    }),
  )
  assert.match(sys.text, /syscall=getaddrinfo, hostname=nope\.invalid/)
  assert.match(sys.hint, /DNS/)
})

test('logger: levels, scopes, errors in full, file and ring', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'log-'))
  const log = createLogger({ level: 'info', dir, stderr: false })
  const l = log.scope('llm')
  l.debug('hidden')
  l.info('request', { provider: 'azure', messages: 3 })
  l.error(
    'failed',
    new Error('outer', { cause: Object.assign(new Error('inner'), { code: 'ECONNRESET' }) }),
  )
  assert.equal(log.ring.length, 2)
  assert.match(log.ring[0].text, /^request provider=azure messages=3$/)
  assert.match(log.ring[1].text, /caused by: Error: inner \[ECONNRESET\]/)
  assert.match(log.ring[1].text, /hint: the connection was reset/)
  const file = fs.readFileSync(path.join(dir, 'harness.log'), 'utf8')
  assert.match(file, /INFO {2}\[llm\] request/)
  log.setLevel('debug')
  l.debug('now shown')
  assert.equal(log.ring.at(-1).text, 'now shown')
})

/**
 * Boot the llm plugin against a local endpoint.
 *
 * @param {number} port
 * @param {object} config  llm plugin config
 */
async function bootLlm(port, config) {
  return boot({
    plugins: ['llm'],
    env: {
      OPENAI_API_ENDPOINT: `http://127.0.0.1:${port}/v1`,
      OPENAI_API_KEY: 'k',
      OPENAI_API_MODEL: 'm',
      HTTPS_PROXY: undefined,
      https_proxy: undefined,
      HTTP_PROXY: undefined,
      http_proxy: undefined,
    },
    config: { plugins: { config: { llm: { probeProps: false, ...config } } } },
  })
}

/** Run one model call and return the error it throws (or null). */
async function callError(b) {
  const llm = b.kernel.services.get('llm').impl
  try {
    for await (const d of llm.stream({
      provider: 'openai',
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      void d
    }
    return null
  } catch (e) {
    return e
  }
}

test('llm: a server that never answers hits headersTimeoutMs with a clear message and a log line', async () => {
  const silent = net.createServer(() => {}) // accepts, never replies
  await new Promise((r) => silent.listen(0, '127.0.0.1', r))
  const b = await bootLlm(silent.address().port, { headersTimeoutMs: 1000, retries: 1 })
  try {
    const e = await callError(b)
    assert.ok(e)
    assert.match(
      e.message,
      /^POST http:\/\/127\.0\.0\.1:\d+\/v1\/chat\/completions \(openai m, 1 messages\) failed/,
    )
    assert.match(e.message, /UND_ERR_HEADERS_TIMEOUT/)
    assert.match(e.message, /Raise llm\.headersTimeoutMs/)
    const r = await (
      await fetch(`${b.base}/logs?scope=llm&level=warn`, {
        headers: { 'x-harness-token': b.kernel.token },
      })
    ).json()
    assert.ok(r.lines.some((l) => l.level === 'error' && /UND_ERR_HEADERS_TIMEOUT/.test(l.text)))
  } finally {
    await b.close()
    silent.close()
  }
})

test('llm: a reset connection is retried before the first byte; HTTP errors name provider, host and model', async () => {
  let n = 0
  const flaky = http.createServer((req, res) => {
    n += 1
    if (n === 1) {
      return req.socket.destroy() // first attempt: connection reset
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n')
    res.end('data: [DONE]\n\n')
  })
  await new Promise((r) => flaky.listen(0, '127.0.0.1', r))
  const b = await bootLlm(flaky.address().port, { retries: 2 })
  try {
    assert.equal(await callError(b), null)
    assert.equal(n, 2, 'one retry after the reset')
    const lines = b.kernel.logger.ring.filter((l) => l.scope === 'llm').map((l) => l.text)
    assert.ok(lines.some((t) => /attempt 1 of openai m, 1 messages failed/.test(t)))
    assert.ok(lines.some((t) => /\(openai m, 1 messages\) attempt 2\b/.test(t)))
  } finally {
    await b.close()
    flaky.close()
  }
  const bad = http.createServer((req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'Incorrect API key' } }))
  })
  await new Promise((r) => bad.listen(0, '127.0.0.1', r))
  const c = await bootLlm(bad.address().port, {})
  try {
    const e = await callError(c)
    assert.match(
      e.message,
      /^openai returned HTTP 401 Unauthorized: Incorrect API key \(127\.0\.0\.1:\d+, model m\)$/,
    )
  } finally {
    await c.close()
    bad.close()
  }
})

test('llm: backoff — server hints (retry-after-ms, Retry-After, reset headers) and jittered exponential waits', async () => {
  const { serverWait, retryDelay, parseDuration } = await import('../plugins/llm/index.js')
  const H = (o) => ({ get: (k) => o[k] ?? null })
  assert.equal(parseDuration('6m0s'), 360_000)
  assert.equal(parseDuration('1.5s'), 1500)
  assert.equal(parseDuration('250ms'), 250)
  assert.equal(parseDuration('12'), 12_000)
  assert.equal(parseDuration('soon'), null)
  assert.equal(serverWait(H({ 'retry-after-ms': '1500', 'retry-after': '9' })), 1500)
  assert.equal(serverWait(H({ 'retry-after': '7' })), 7000)
  assert.equal(serverWait(H({ 'retry-after': new Date(10_000).toUTCString() }), 4000), 6000)
  assert.equal(
    serverWait(H({ 'x-ratelimit-reset-requests': '2s', 'x-ratelimit-reset-tokens': '20s' })),
    20_000,
  )
  assert.equal(serverWait(H({ 'retry-after': '0' })), null)
  const n = { retryBaseMs: 1000, retryMaxMs: 60_000 }
  // equal jitter: between half and all of min(max, base*3^(n-1))
  assert.equal(
    retryDelay(1, n, null, () => 0),
    500,
  )
  assert.equal(
    retryDelay(1, n, null, () => 1),
    1000,
  )
  assert.equal(
    retryDelay(3, n, null, () => 0.5),
    6750,
  )
  assert.equal(
    retryDelay(9, n, null, () => 1),
    60_000,
  ) // capped
  // a server hint wins, with a little jitter, capped at max
  assert.equal(
    retryDelay(1, n, 5000, () => 0),
    5000,
  )
  assert.ok(retryDelay(1, n, 5000, () => 1) <= 5750)
  assert.equal(
    retryDelay(1, n, 600_000, () => 0),
    60_000,
  )
})

test('llm: 429s use their own retry count, follow retry-after-ms, and report each wait via onRetry', async () => {
  let hits = 0
  const srv = http.createServer((req, res) => {
    req.resume()
    hits++
    if (hits <= 3) {
      res.writeHead(429, { 'retry-after-ms': '40', 'content-type': 'application/json' })
      res.end('{"error":{"message":"rate limited"}}')
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n')
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  // error retries 0: only the separate 429 budget can carry this call
  const b = await bootLlm(srv.address().port, { retries: 0, retries429: 3, retryMaxMs: 2000 })
  try {
    const llm = b.kernel.services.get('llm').impl
    const seen = []
    let text = ''
    for await (const d of llm.stream({
      provider: 'openai',
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      onRetry: (i) => seen.push(i),
    })) {
      text += d.content || ''
    }
    assert.equal(text, 'ok')
    assert.equal(hits, 4)
    assert.deepEqual(
      seen.map((s) => [s.status, s.retry, s.of, s.hinted]),
      [
        [429, 1, 3, true],
        [429, 2, 3, true],
        [429, 3, 3, true],
      ],
    )
    assert.ok(seen.every((s) => s.waitMs >= 40 && s.waitMs < 1100))
    // budget exhausted -> the 429 reaches the caller
    hits = 0
    const b2 = await bootLlm(srv.address().port, { retries429: 1 })
    try {
      assert.match((await callError(b2)).message, /HTTP 429/)
      assert.equal(hits, 2)
    } finally {
      await b2.close()
    }
  } finally {
    await b.close()
    srv.close()
  }
})
