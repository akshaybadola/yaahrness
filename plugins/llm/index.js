/**
 * llm plugin: the "llm" service, a streaming chat client for Azure OpenAI, OpenAI-compatible
 * endpoints, Claude on Azure and Google Gemini. The API key never leaves the server.
 *
 * Example:
 *   const llm = k.services.get('llm')
 *   for await (const delta of llm.stream({ provider: 'azure', messages, signal })) {
 *     if (delta.toolCalls) break          // final item: { toolCalls, thinkingBlocks, usage }
 *     process.stdout.write(delta.content) // text deltas: { content, reasoning }
 *   }
 *   GET /api/llm/config                   // which providers are configured (no secrets)
 */
import { Readable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import {
  anthropicToOpenAI,
  geminiToOpenAI,
  responsesToOpenAI,
  missing,
  REQUIRED,
  status,
  upstream,
} from './provider.js'
// import { anthropicToOpenAI, missing, REQUIRED, status, upstream } from './provider.js'
import { env, sendJson } from '../../kernel/util.js'
import { describeError, wrapError } from '../../kernel/errors.js'
import { Agent, EnvHttpProxyAgent, fetch as undiciFetch } from 'undici'

/**
 * OpenAI-style SSE (after translating Claude's if needed) -> async iterator of parsed `data:` JSON.
 *
 * @param {AsyncIterable<Buffer>} readable
 * @yields {object} each parsed `data:` payload (stops at `[DONE]`)
 */
async function* sseData(readable) {
  const dec = new StringDecoder('utf8')
  let buf = ''
  for await (const chunk of readable) {
    buf += dec.write(chunk)
    const lines = buf.split('\n')
    buf = lines.pop()
    for (const raw of lines) {
      const line = raw.trim()
      if (!line.startsWith('data:')) {
        continue
      }
      const data = line.slice(5).trim()
      if (data === '[DONE]') {
        return
      }
      try {
        yield JSON.parse(data)
      } catch {
        /* partial / keep-alive */
      }
    }
  }
}

const windows = new Map() // `${provider}:${model}` -> number|null (probe results)

/**
 * Context window size for a model: the `contextWindows` setting ({model: tokens}, "*" for any)
 * wins; for the OpenAI-compatible provider, llama.cpp's GET /props (`n_ctx`) is probed once.
 *
 * Example: await contextWindow({ contextWindows: { 'gpt-4.1': 1047576 } }, 'openai', 'gpt-4.1')
 *
 * @param {object} cfg  plugin config
 * @param {string} provider
 * @param {string} model
 * @returns {Promise<number|null>}
 */
export async function contextWindow(cfg, provider, model) {
  const set = cfg?.contextWindows || {}
  const n = Number(set[model] ?? set['*'])
  if (n > 0) {
    return n
  }
  const key = `${provider}:${model}`
  if (windows.has(key)) {
    return windows.get(key)
  }
  let found = null
  if (provider === 'openai' && cfg?.probeProps !== false) {
    const base = env('OPENAI_API_ENDPOINT').replace(/\/+$/, '').replace(/\/v1$/, '')
    try {
      const res = await fetch(`${base}/props`, { signal: AbortSignal.timeout(2000) })
      if (res.ok) {
        const j = await res.json()
        found = Number(j.default_generation_settings?.n_ctx || j.n_ctx) || null
      }
    } catch {
      /* not llama.cpp, or unreachable: no window */
    }
  }
  windows.set(key, found)
  return found
}

/**
 * service "llm":
 *   stream({ provider, model, effort, temperature, messages, tools, signal })
 *     -> async iterator of { content, reasoning } deltas, then ONE final
 *        { toolCalls, thinkingBlocks, usage, timings?, contextWindow }
 *   (`timings` is llama.cpp's server-side timing object when it sends one)
 *   messages / tools are OpenAI-style (tools: [{type:'function', function:{name,description,parameters}}]).
 *   Assistant messages may carry `thinking_blocks` (Claude); tool results are {role:'tool', tool_call_id, content}.
 *   Throws on upstream errors. Aborting `signal` cancels the upstream request.
 */
async function* stream(args) {
  const window = await contextWindow(cfg, args.provider, args.model || '')
  const t0 = Date.now()
  let first = 0
  let chars = 0
  try {
    for await (const d of rawStream(args)) {
      if (!d.toolCalls) {
        if (!first) {
          first = Date.now()
          log.debug(`first token after ${first - t0} ms`, {
            provider: args.provider,
            model: args.model,
          })
        }
        chars += (d.content || '').length + (d.reasoning || '').length
      } else {
        log.info(`reply complete after ${Date.now() - t0} ms`, {
          provider: args.provider,
          model: args.model || '-',
          chars,
          toolCalls: d.toolCalls.length,
          ...(d.usage
            ? { prompt: d.usage.prompt_tokens, completion: d.usage.completion_tokens }
            : {}),
        })
      }
      yield d.toolCalls ? { ...d, contextWindow: window } : d
    }
  } catch (e) {
    if (args.signal?.aborted) {
      log.info(`request cancelled after ${Date.now() - t0} ms`, { provider: args.provider })
      throw e
    }
    if (e.cause || e.status) {
      throw e // already described (postWithRetry / HTTP status)
    }
    const err = wrapError(
      e,
      `reading the ${args.provider} stream${first ? ` (${chars} chars received)` : ''}`,
    )
    log.error(err.message, e)
    throw err
  }
}

let cfg = {}

/** Streams raw provider chunks for one LLM call (no retries, no logging). */
async function* rawStream({
  provider,
  model,
  effort,
  temperature,
  messages,
  tools,
  signal,
  onRetry,
}) {
  if (!REQUIRED[provider]) {
    throw new Error(`Unknown provider "${provider}"`)
  }
  console.log("Provider", provider)
  const m = missing(provider)
  if (m.length) {
    throw new Error(
      `Missing environment variable${m.length > 1 ? 's' : ''}: ${m.join(', ')}. Set ${m.length > 1 ? 'them' : 'it'} in the shell that starts the server and restart.`,
    )
  }
  const input = { messages, stream: true }
  if (model) {
    input.model = model
  }
  if (effort) {
    input.reasoning_effort = effort
  }
  if (tools?.length) {
    input.tools = tools
  }
  if (temperature !== '' && temperature != null && !isNaN(Number(temperature))) {
    input.temperature = Number(temperature)
  }
  const {
    url,
    headers,
    body,
    anthropic,
    responses,
    gemini,
    model: used,
  } = upstream(provider, input)
  // const { url, headers, body, anthropic } = upstream(provider, input)
  const what = `${provider}${model ? ' ' + model : ''}, ${messages.length} messages${tools?.length ? `, ${tools.length} tools` : ''}`
  const res = await postWithRetry(url, {
    headers,
    body: JSON.stringify(body),
    signal,
    what,
    onRetry: typeof onRetry === 'function' ? onRetry : undefined,
  })
  if (!res.ok) {
    let detail = await res.text().catch(() => '')
    try {
      const j = JSON.parse(detail)
      detail = j.error?.message || j.message || detail
    } catch {}
    const msg = `${provider} returned HTTP ${res.status} ${res.statusText}${detail ? `: ${detail}` : ''} (${new URL(url).host}${model ? `, model ${model}` : ''})`
    log.error(msg)
    throw Object.assign(new Error(msg), { status: res.status })
  }
  log.debug(`streaming reply (${what})`, { contentType: res.headers.get('content-type') })
  if ((res.headers.get('content-type') || '').includes('application/json')) {
    // upstream ignored stream:true
    const j = await res.json()
    const msg = j.choices?.[0]?.message
    const reasoning = msg?.reasoning_content || msg?.reasoning
    if (reasoning || msg?.content) {
      yield { content: msg?.content || '', reasoning: reasoning || '' }
    }
    yield {
      toolCalls: (msg?.tool_calls || []).map((t) => ({
        id: t.id,
        name: t.function?.name,
        arguments: t.function?.arguments || '{}',
      })),
      thinkingBlocks: [],
      usage: j.usage,
      ...(j.timings ? { timings: j.timings } : {}),
    }
    return
  }
  let readable = Readable.fromWeb(res.body)
  if (anthropic) {
    readable = readable.pipe(anthropicToOpenAI())
  } else if (responses) {
    readable = readable.pipe(responsesToOpenAI())
  } else if (gemini) {
    readable = readable.pipe(geminiToOpenAI(used))
  }
  // if (anthropic) {
  //   readable = readable.pipe(anthropicToOpenAI())
  // }
  const calls = []
  const thinkingBlocks = []
  let usage
  let timings
  for await (const j of sseData(readable)) {
    if (j.error) {
      throw new Error(j.error.message || 'Stream error')
    }
    if (j.usage) {
      usage = j.usage
    }
    if (j.timings) {
      timings = j.timings
    }
    const d = j.choices?.[0]?.delta // Azure may send chunks with empty `choices`
    for (const t of d?.tool_calls || []) {
      const c = (calls[t.index ?? 0] ||= { id: '', name: '', arguments: '' })
      if (t.id) {
        c.id = t.id
      }
      if (t.function?.name) {
        c.name += t.function.name
      }
      if (t.function?.arguments) {
        c.arguments += t.function.arguments
      }
    }
    if (d?.thinking_block) {
      thinkingBlocks.push(d.thinking_block)
    }
    const content = d?.content || ''
    const reasoning = d?.reasoning_content || d?.reasoning || ''
    if (content || reasoning) {
      yield { content, reasoning }
    }
  }
  yield {
    toolCalls: calls.filter((c) => c && c.name),
    thinkingBlocks,
    usage,
    ...(timings ? { timings } : {}),
  }
}

/** The plugin's logger (set in setup). */
let log = Object.assign(() => {}, { debug() {}, info() {}, warn() {}, error() {} })
let agent = null

/** Network timeouts and retries in effect (config keys, with defaults). */
export const netSettings = () => ({
  connectTimeoutMs: Number(cfg.connectTimeoutMs) || 30_000,
  headersTimeoutMs: Number(cfg.headersTimeoutMs) || 300_000,
  bodyTimeoutMs: Number(cfg.bodyTimeoutMs) || 300_000,
  retries: Number.isInteger(cfg.retries) ? cfg.retries : 2,
  retries429: Number.isInteger(cfg.retries429) ? cfg.retries429 : 6,
  retryBaseMs: Number(cfg.retryBaseMs) || 1000,
  retryMaxMs: Number(cfg.retryMaxMs) || 60_000,
})

/**
 * Parse a duration header value: plain seconds ("12", "0.5"), Go-style ("1m30s", "6m0s", "250ms").
 *
 * @param {string|null} v
 * @returns {number|null} milliseconds
 */
export function parseDuration(v) {
  if (v === null || v === undefined || v === '') {
    return null
  }
  const s = String(v).trim()
  if (/^\d+(\.\d+)?$/.test(s)) {
    return Number(s) * 1000
  }
  const m = s.match(
    /^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m(?!s))?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?$/,
  )
  if (!m || !m.slice(1).some(Boolean)) {
    return null
  }
  const [h, min, sec, ms] = m.slice(1).map((x) => Number(x || 0))
  return ((h * 60 + min) * 60 + sec) * 1000 + ms
}

/**
 * How long the server asks us to wait, from `retry-after-ms`, `Retry-After` (seconds or an HTTP
 * date) or, failing those, the `x-ratelimit-reset-requests/-tokens` headers (Azure, OpenAI).
 *
 * @param {{get: Function}} headers
 * @param {number} [now]
 * @returns {number|null} milliseconds (null when the server gave no hint)
 */
export function serverWait(headers, now = Date.now()) {
  const ms = Number(headers.get('retry-after-ms'))
  if (ms > 0) {
    return ms
  }
  const ra = headers.get('retry-after')
  if (ra) {
    const secs = parseDuration(ra)
    if (secs !== null && secs > 0) {
      return secs
    }
    const date = Date.parse(ra)
    if (!isNaN(date) && date > now) {
      return date - now
    }
  }
  const resets = ['x-ratelimit-reset-requests', 'x-ratelimit-reset-tokens']
    .map((h) => parseDuration(headers.get(h)))
    .filter((x) => x > 0)
  return resets.length ? Math.max(...resets) : null
}

/**
 * Delay before retry number `attempt` (1-based): the server's hint plus a little jitter when it gave
 * one, else "equal jitter" exponential backoff (half of min(max, base·3^(attempt-1)) plus a random
 * part up to the other half), so parallel calls hitting the same limit spread out. Never above max.
 *
 * @param {number} attempt
 * @param {{retryBaseMs: number, retryMaxMs: number}} n
 * @param {number|null} hint  server wait (ms)
 * @param {() => number} [random]
 * @returns {number} milliseconds
 */
export function retryDelay(attempt, n, hint, random = Math.random) {
  if (hint !== null && hint !== undefined && hint > 0) {
    return Math.round(Math.min(hint + random() * Math.min(1000, 250 + hint * 0.1), n.retryMaxMs))
  }
  const cap = Math.min(n.retryMaxMs, n.retryBaseMs * 3 ** (attempt - 1))
  return Math.round(cap / 2 + random() * (cap / 2))
}

/** The HTTP dispatcher: timeouts from config; honours HTTPS_PROXY / NO_PROXY when set. */
function dispatcher() {
  if (!agent) {
    const n = netSettings()
    const opts = {
      connect: { timeout: n.connectTimeoutMs },
      headersTimeout: n.headersTimeoutMs,
      bodyTimeout: n.bodyTimeoutMs,
    }
    const proxied = Boolean(env('HTTPS_PROXY') || env('https_proxy'))
    agent = proxied ? new EnvHttpProxyAgent(opts) : new Agent(opts)
    log.debug('http dispatcher', { ...n, proxy: proxied ? 'HTTPS_PROXY' : 'none' })
  }
  return agent
}

/** Errors worth another attempt before any response arrived. */
const RETRY_CODES = new Set([
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'EPIPE',
  'ENETUNREACH',
  'EHOSTUNREACH',
])
/** HTTP statuses worth another attempt. */
const RETRY_STATUS = new Set([408, 429, 500, 502, 503, 504])

/** Wait, unless aborted. */
const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(t)
      reject(signal.reason || new Error('aborted'))
    })
  })

/**
 * POST with timeouts, logging and retries. Retries happen only before a response body is read, so
 * nothing is ever streamed twice.
 *
 * @param {string} url
 * @param {{headers: object, body: string, signal?: AbortSignal, what: string}} o  `what` names the
 *   call in logs and errors (provider, model, message count)
 * @returns {Promise<Response>}
 * @throws {Error} with the cause chain, the attempts and a hint
 */
export async function postWithRetry(url, { headers, body, signal, what, onRetry }) {
  const n = netSettings()
  const u = new URL(url)
  const where = `${u.origin}${u.pathname}` // never log query strings (keys can live there)
  let lastErr
  let tries429 = 0 // 429s have their own, larger budget
  let triesOther = 0
  /** Tell the caller (UI) we are waiting; never let its errors break the call. */
  const notify = (info) => {
    try {
      onRetry?.(info)
    } catch {}
  }
  for (let attempt = 1; ; attempt++) {
    const t0 = Date.now()
    // the first attempt is routine (debug); a retry is worth seeing
    log[attempt > 1 ? 'info' : 'debug'](`POST ${where} (${what}) attempt ${attempt}`, {
      bytes: body.length,
    })
    try {
      const res = await undiciFetch(url, {
        method: 'POST',
        headers,
        body,
        signal,
        dispatcher: dispatcher(),
      })
      log[res.ok ? 'debug' : 'warn'](
        `HTTP ${res.status} from ${u.host} after ${Date.now() - t0} ms (${what})`,
      )
      const is429 = res.status === 429
      const budget = is429 ? n.retries429 : n.retries
      const used = is429 ? tries429 : triesOther
      if (RETRY_STATUS.has(res.status) && used < budget) {
        if (is429) {
          tries429++
        } else {
          triesOther++
        }
        const hint = serverWait(res.headers)
        const wait = retryDelay(used + 1, n, hint)
        const text = await res.text().catch(() => '')
        log.warn(
          `retrying ${what} in ${wait} ms (${is429 ? '429' : 'error'} retry ${used + 1}/${budget}${hint ? `, server asked ${hint} ms` : ''}): HTTP ${res.status} ${text.slice(0, 300)}`,
        )
        notify({ status: res.status, waitMs: wait, retry: used + 1, of: budget, hinted: !!hint })
        await sleep(wait, signal)
        continue
      }
      return res
    } catch (e) {
      if (signal?.aborted) {
        throw e
      }
      lastErr = e
      log.warn(`attempt ${attempt} of ${what} failed after ${Date.now() - t0} ms`, e)
      const code = describeError(e).code
      if (!RETRY_CODES.has(code) || triesOther >= n.retries) {
        break
      }
      triesOther++
      const wait = retryDelay(triesOther, n, null)
      notify({ code, waitMs: wait, retry: triesOther, of: n.retries, hinted: false })
      await sleep(wait, signal)
    }
  }
  const err = wrapError(lastErr, `POST ${where} (${what}) failed`)
  log.error(err.message)
  throw err
}

export default {
  /**
   * Plugin entry point: provides the "llm" service and GET /config.
   *
   * @param {object} k  kernel API object
   */
  setup(k) {
    cfg = k.config || {}
    log = k.logger
    agent = null
    k.settings.effective(() => ({
      probeProps: true,
      contextWindows: {},
      ...netSettings(),
      ...k.config,
    }))
    k.services.provide('llm', { stream, status })
    k.http.route('GET', '/config', (req, res) => sendJson(res, 200, status()))
  },
}
