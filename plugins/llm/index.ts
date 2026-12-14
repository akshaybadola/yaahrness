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
  configure,
  geminiToOpenAI,
  responsesToOpenAI,
  missing,
  instanceOf,
  prefixOf,
  providerIds,
  setInstances,
  setting,
  status,
  upstream,
} from './provider.ts'
import { env, sendJson } from '../../kernel/util.ts'
import { describeError, wrapError } from '../../kernel/errors.ts'
import { Agent, EnvHttpProxyAgent, fetch as undiciFetch } from 'undici'
import type { Dispatcher, Response as UndiciResponse } from 'undici'
import type { Logger, PluginApi } from '../../sdk/types.ts'
import type { LlmDelta, LlmStreamArgs } from '../../sdk/services.ts'

/* eslint-disable @typescript-eslint/no-explicit-any -- SSE payloads and JSON replies of the
   upstream APIs are loose JSON */

/** plugins.config.llm: network settings and context windows. */
export interface LlmConfig {
  connectTimeoutMs?: number
  headersTimeoutMs?: number
  bodyTimeoutMs?: number
  retries?: number
  retries429?: number
  retryBaseMs?: number
  retryMaxMs?: number
  /** {model: tokens}, "*" for any */
  contextWindows?: Record<string, number>
  /** probe llama.cpp's GET /props for n_ctx (OpenAI-compatible provider) */
  probeProps?: boolean
  /** endpoints, keys and models per provider (read by variable name through k.env) */
  providers?: Record<string, unknown>
  /** named provider instances: id → { api, endpoint, key, models, label, … } (see provider.ts) */
  instances?: Record<string, unknown>
}

/** Retry progress for the UI. */
export interface RetryInfo {
  status?: number
  code?: string
  waitMs: number
  retry: number
  of: number
  hinted: boolean
}

/**
 * OpenAI-style SSE (after translating Claude's if needed) -> async iterator of parsed `data:` JSON.
 */
async function* sseData(readable: AsyncIterable<Buffer | string>): AsyncGenerator<any> {
  const dec = new StringDecoder('utf8')
  let buf = ''
  for await (const chunk of readable) {
    buf += dec.write(chunk)
    const lines = buf.split('\n')
    buf = lines.pop() ?? ''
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
        // ignore: a partial line or keep-alive
      }
    }
  }
}

const windows = new Map<string, number | null>() // `${provider}:${model}` -> number|null (probe results)

/**
 * Context window size for a model: the `contextWindows` setting ({model: tokens}, "*" for any)
 * wins; for the OpenAI-compatible provider, llama.cpp's GET /props (`n_ctx`) is probed once.
 *
 * Example: await contextWindow({ contextWindows: { 'gpt-4.1': 1047576 } }, 'openai', 'gpt-4.1')
 */
export async function contextWindow(
  cfg: LlmConfig | undefined,
  provider: string,
  model: string,
): Promise<number | null> {
  const set = cfg?.contextWindows || {}
  const n = Number(set[model] ?? set['*'])
  if (n > 0) {
    return n
  }
  const key = `${provider}:${model}`
  if (windows.has(key)) {
    return windows.get(key) ?? null
  }
  let found: number | null = null
  const probes = provider === 'openai' || instanceOf(provider)?.api === 'openai-chat'
  if (probes && cfg?.probeProps !== false) {
    const base = setting(`${prefixOf(provider)}_API_ENDPOINT`)
      .replace(/\/+$/, '')
      .replace(/\/v1$/, '')
    try {
      const res = await fetch(`${base}/props`, { signal: AbortSignal.timeout(2000) })
      if (res.ok) {
        const j: any = await res.json()
        found = Number(j.default_generation_settings?.n_ctx || j.n_ctx) || null
      }
    } catch {
      // ignore: not llama.cpp, or unreachable: no window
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
async function* stream(args: LlmStreamArgs): AsyncGenerator<LlmDelta> {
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
    if ((e as Error).cause || (e as { status?: number }).status) {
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

let cfg: LlmConfig = {}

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
}: LlmStreamArgs): AsyncGenerator<LlmDelta> {
  // own keys only: "constructor" or "toString" are not providers
  if (typeof provider !== 'string' || !providerIds().includes(provider)) {
    throw new Error(`Unknown provider "${provider}"`)
  }
  const m = missing(provider)
  if (m.length) {
    throw new Error(
      instanceOf(provider)
        ? `Provider "${provider}" lacks ${m.join(', ')} (plugins.config.llm.instances in the config file).`
        : `Missing environment variable${m.length > 1 ? 's' : ''}: ${m.join(', ')}. Set ${m.length > 1 ? 'them' : 'it'} in the shell that starts the server and restart.`,
    )
  }
  const input: Record<string, unknown> = { messages, stream: true }
  if (model) {
    input.model = model
  }
  if (effort) {
    input.reasoning_effort = effort
  }
  if (tools?.length) {
    input.tools = tools
  }
  if ((temperature as unknown) !== '' && temperature != null && !isNaN(Number(temperature))) {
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
    onRetry: typeof onRetry === 'function' ? (onRetry as (i: RetryInfo) => void) : undefined,
  })
  if (!res.ok) {
    let detail = await res.text().catch(() => '')
    try {
      const j = JSON.parse(detail)
      detail = j.error?.message || j.message || detail
    } catch {
      // ignore: not JSON, the text is the detail
    }
    const msg = `${provider} returned HTTP ${res.status} ${res.statusText}${detail ? `: ${detail}` : ''} (${new URL(url).host}${model ? `, model ${model}` : ''})`
    log.error(msg)
    throw Object.assign(new Error(msg), { status: res.status })
  }
  log.debug(`streaming reply (${what})`, { contentType: res.headers.get('content-type') })
  if ((res.headers.get('content-type') || '').includes('application/json')) {
    // upstream ignored stream:true
    const j: any = await res.json()
    const msg = j.choices?.[0]?.message
    const reasoning = msg?.reasoning_content || msg?.reasoning
    if (reasoning || msg?.content) {
      yield { content: msg?.content || '', reasoning: reasoning || '' }
    }
    yield {
      toolCalls: (msg?.tool_calls || []).map((t: any) => ({
        id: t.id,
        name: t.function?.name,
        arguments: t.function?.arguments || '{}',
      })),
      thinkingBlocks: [],
      usage: numbersOnly(j.usage),
      ...(j.timings ? { timings: numbersOnly(j.timings) } : {}),
    }
    return
  }
  if (!res.body) {
    throw new Error(`${provider} sent no body (${what})`)
  }
  let readable: Readable = Readable.fromWeb(res.body as import('node:stream/web').ReadableStream)
  if (anthropic) {
    readable = readable.pipe(anthropicToOpenAI())
  } else if (responses) {
    readable = readable.pipe(responsesToOpenAI())
  } else if (gemini) {
    readable = readable.pipe(geminiToOpenAI(used))
  }
  const calls: Array<{ id: string; name: string; arguments: string }> = []
  const thinkingBlocks: unknown[] = []
  let usage: Record<string, unknown> | undefined
  let timings: Record<string, unknown> | undefined
  for await (const j of sseData(readable)) {
    if (j.error) {
      throw new Error(j.error.message || 'Stream error')
    }
    if (j.usage) {
      usage = numbersOnly(j.usage)
    }
    if (j.timings) {
      timings = numbersOnly(j.timings)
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
let log: Logger = Object.assign(() => {}, { debug() {}, info() {}, warn() {}, error() {} })
let agent: Dispatcher | null = null

/** Network timeouts and retries in effect. */
export interface NetSettings {
  connectTimeoutMs: number
  headersTimeoutMs: number
  bodyTimeoutMs: number
  retries: number
  retries429: number
  retryBaseMs: number
  retryMaxMs: number
}

/** Network timeouts and retries in effect (config keys, with defaults). */
export const netSettings = (): NetSettings => ({
  connectTimeoutMs: Number(cfg.connectTimeoutMs) || 30_000,
  headersTimeoutMs: Number(cfg.headersTimeoutMs) || 300_000,
  bodyTimeoutMs: Number(cfg.bodyTimeoutMs) || 300_000,
  retries: Number.isInteger(cfg.retries) ? (cfg.retries as number) : 2,
  retries429: Number.isInteger(cfg.retries429) ? (cfg.retries429 as number) : 6,
  retryBaseMs: Number(cfg.retryBaseMs) || 1000,
  retryMaxMs: Number(cfg.retryMaxMs) || 60_000,
})

/**
 * Parse a duration header value: plain seconds ("12", "0.5"), Go-style ("1m30s", "6m0s", "250ms").
 */
export function parseDuration(v: string | null | undefined): number | null {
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
  const [h = 0, min = 0, sec = 0, ms = 0] = m.slice(1).map((x) => Number(x || 0))
  return ((h * 60 + min) * 60 + sec) * 1000 + ms
}

/**
 * How long the server asks us to wait, from `retry-after-ms`, `Retry-After` (seconds or an HTTP
 * date) or, failing those, the `x-ratelimit-reset-requests/-tokens` headers (Azure, OpenAI).
 */
export function serverWait(
  headers: { get(name: string): string | null },
  now = Date.now(),
): number | null {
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
    .filter((x): x is number => x !== null && x > 0)
  return resets.length ? Math.max(...resets) : null
}

/**
 * Delay before retry number `attempt` (1-based): the server's hint plus a little jitter when it gave
 * one, else "equal jitter" exponential backoff (half of min(max, base·3^(attempt-1)) plus a random
 * part up to the other half), so parallel calls hitting the same limit spread out. Never above max.
 */
export function retryDelay(
  attempt: number,
  n: Pick<NetSettings, 'retryBaseMs' | 'retryMaxMs'>,
  hint: number | null | undefined,
  random: () => number = Math.random,
): number {
  if (hint !== null && hint !== undefined && hint > 0) {
    return Math.round(Math.min(hint + random() * Math.min(1000, 250 + hint * 0.1), n.retryMaxMs))
  }
  const cap = Math.min(n.retryMaxMs, n.retryBaseMs * 3 ** (attempt - 1))
  return Math.round(cap / 2 + random() * (cap / 2))
}

/** The HTTP dispatcher: timeouts from config; honours HTTPS_PROXY / NO_PROXY when set. */
function dispatcher(): Dispatcher {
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
const sleep = (ms: number, signal: AbortSignal | undefined) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(t)
      reject(signal?.reason || new Error('aborted'))
    })
  })

/**
 * POST with timeouts, logging and retries. Retries happen only before a response body is read, so
 * nothing is ever streamed twice.
 *
 * @throws {Error} with the cause chain, the attempts and a hint
 */
export async function postWithRetry(
  url: string,
  {
    headers,
    body,
    signal,
    what,
    onRetry,
  }: {
    headers: Record<string, string>
    body: string
    signal?: AbortSignal | undefined
    what: string
    onRetry?: ((info: RetryInfo) => void) | undefined
  },
): Promise<UndiciResponse> {
  const n = netSettings()
  const u = new URL(url)
  const where = `${u.origin}${u.pathname}` // never log query strings (keys can live there)
  let lastErr: unknown
  let tries429 = 0 // 429s have their own, larger budget
  let triesOther = 0
  /** Tell the caller (UI) we are waiting; never let its errors break the call. */
  const notify = (info: RetryInfo) => {
    try {
      onRetry?.(info)
    } catch {
      // ignore: a failing UI callback must not break the call
    }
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
        ...(signal ? { signal } : {}),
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
      const code = describeError(e).code ?? ''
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
   */
  setup(k: PluginApi<LlmConfig>) {
    cfg = k.config || {}
    log = k.logger
    agent = null
    // provider settings (endpoints, keys, models) by variable name: plugins.config.llm.providers.*
    // in the config file, the shell on top (kernel/options.ts)
    configure((name) => k.env(name))
    // named instances: plugins.config.llm.instances (their keys are masked like secrets)
    for (const problem of setInstances(k.config?.instances)) {
      k.logger.warn(problem)
    }
    // providers stay out: they hold keys (the Config tab shows them, masked)
    const { providers: _providers, instances: _instances, ...shown } = k.config || {}
    k.settings.effective(() => ({
      probeProps: true,
      contextWindows: {},
      ...netSettings(),
      ...shown,
    }))
    k.services.provide('llm', { stream, status })
    k.http.route('GET', '/config', (req, res) => sendJson(res, 200, status()))
  },
}

/**
 * A provider's `usage`/`timings` object with only finite numbers kept (nested objects up to two
 * levels, e.g. prompt_tokens_details.cached_tokens). It is stored in the log and shown by viewers,
 * so an endpoint must not be able to put text there (K-3).
 *
 * Example: numbersOnly({ prompt_tokens: 5, x: '<img>', d: { cached_tokens: 2 } })
 *   // { prompt_tokens: 5, d: { cached_tokens: 2 } }
 */
export function numbersOnly(v: unknown, depth = 0): Record<string, any> | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) {
    return undefined
  }
  const out: Record<string, any> = {}
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (typeof x === 'number' && Number.isFinite(x)) {
      out[k] = x
    } else if (depth < 2 && x && typeof x === 'object') {
      const inner = numbersOnly(x, depth + 1)
      if (inner && Object.keys(inner).length) {
        out[k] = inner
      }
    }
  }
  return out
}
