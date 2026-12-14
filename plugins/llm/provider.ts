/**
 * Provider details for the llm plugin: which settings each provider needs, the model lists, and
 * one adapter per upstream API. Settings are named by their shell variables (AZURE_API_KEY, …);
 * their values come from the config file (`plugins.config.llm.providers.*`, see plugin.json) with
 * the shell on top, through the lookup the plugin installs with `configure(k.env)`. The rest of the plugin speaks OpenAI Chat Completions
 * (requests and SSE chunks); each adapter translates the request out and the stream back.
 *
 * APIs:
 *   openai-chat         POST .../chat/completions          (default; also llama.cpp & co.)
 *   openai-responses    POST .../responses                 (<P>_API_STYLE=responses or <P>_RESPONSES_MODELS)
 *   anthropic-messages  POST .../v1/messages               (Anthropic; Claude on Azure / Foundry at .../anthropic/v1/messages)
 *   gemini-generate     POST .../models/<m>:streamGenerateContent?alt=sse   (Google Gemini API)
 *
 * Providers: the built-in `azure`, `openai`, `gemini`, `anthropic` (settings by shell variable) and
 * named instances (`plugins.config.llm.instances.<id>`: `api`, `endpoint`, `key`, `models`, …) that
 * `setInstances` installs. An instance's settings are served under virtual variable names
 * (`X_<ID>_API_KEY`, …), so every adapter reads built-in and named providers the same way.
 *
 * Example:
 *   configure(k.env)                     // settings from the config file (shell overrides)
 *   setInstances({ llama: { api: 'openai-chat', endpoint: 'http://127.0.0.1:9980/v1', models: ['m'] } })
 *   missing('azure')                     // ['AZURE_API_KEY', ...] when not configured
 *   const { url, headers, body, anthropic, responses } = upstream('openai', { model, messages, stream: true })
 *   readable.pipe(anthropicToOpenAI())   // Claude SSE    -> OpenAI-style SSE chunks
 *   readable.pipe(responsesToOpenAI())   // Responses SSE -> OpenAI-style SSE chunks
 *   readable.pipe(geminiToOpenAI())      // Gemini SSE    -> OpenAI-style SSE chunks
 *
 * Reasoning state round-trips through `thinking_blocks` on assistant messages: Claude blocks are
 * {type:'thinking'|'redacted_thinking'}, Responses items are {type:'reasoning'} (encrypted), Gemini
 * thought signatures are one {type:'gemini_signatures'} block per reply. Each
 * adapter replays only its own kind, so switching models mid-conversation is safe.
 */
import { Transform } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import { env as processEnv } from '../../kernel/util.ts'

/* eslint-disable @typescript-eslint/no-explicit-any -- this module translates JSON wire formats
   (OpenAI, Anthropic, Responses, Gemini requests and SSE events): their objects stay loose */

/** A JSON object of an upstream wire format. */
type Wire = Record<string, any>

/**
 * Where settings are read from: the plugin's `k.env` once `configure` installed it; without the
 * plugin (tests, tools) the process environment.
 */
let lookup: (name: string) => string = processEnv

/**
 * Install the settings lookup (the llm plugin passes `k.env`).
 */
export function configure(read: (name: string) => string): void {
  lookup = read
}

/** A named provider instance (`plugins.config.llm.instances.<id>`). */
export interface Instance {
  id: string
  api: Api
  endpoint: string
  key: string
  models: string[]
  label: string
  /** maxOutputTokens, reasoningSummary, maxTokens, version, cache, cacheTtl, thinkingDisplay, includeThoughts */
  opts: Record<string, string>
}

/** The upstream APIs. */
export type Api = 'anthropic-messages' | 'openai-responses' | 'openai-chat' | 'gemini-generate'

/** Provider ids the plugin knows by shell variable. */
export const BUILTIN = ['azure', 'openai', 'gemini', 'anthropic']
const APIS: readonly string[] = [
  'openai-chat',
  'openai-responses',
  'anthropic-messages',
  'gemini-generate',
]
const INSTANCE_KEYS = [
  'api',
  'endpoint',
  'key',
  'models',
  'label',
  'maxOutputTokens',
  'reasoningSummary',
  'maxTokens',
  'version',
  'cache',
  'cacheTtl',
  'thinkingDisplay',
  'includeThoughts',
]
/** An instance id: lower case, digits and hyphens. */
export const INSTANCE_ID = /^[a-z][a-z0-9-]{0,30}$/

let instances: Record<string, Instance> = {}

/**
 * Parse `plugins.config.llm.instances`. Entries with a problem are left out and named in `errors`.
 *
 * Example: parseInstances({ v: { api: 'openai-chat', endpoint: 'https://x/v1', models: ['a'] } })
 */
export function parseInstances(raw: unknown): {
  instances: Record<string, Instance>
  errors: string[]
} {
  const out: Record<string, Instance> = {}
  const errors: string[] = []
  if (raw === undefined || raw === null || raw === '') {
    return { instances: out, errors }
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { instances: out, errors: ['llm.instances must be a map of id to settings'] }
  }
  for (const [id, v] of Object.entries(raw)) {
    const bad = (m: string) => errors.push(`llm.instances.${id}: ${m}`)
    if (!INSTANCE_ID.test(id) || BUILTIN.includes(id)) {
      bad(`the id must match ${INSTANCE_ID} and not be one of ${BUILTIN.join(', ')}`)
      continue
    }
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      bad('must be a map')
      continue
    }
    const o = v as Record<string, unknown>
    const unknown = Object.keys(o).filter((k) => !INSTANCE_KEYS.includes(k))
    if (unknown.length) {
      bad(`unknown setting ${unknown.join(', ')}`)
      continue
    }
    if (typeof o['api'] !== 'string' || !APIS.includes(o['api'])) {
      bad(`api must be one of ${APIS.join(', ')}`)
      continue
    }
    /** A string or number setting as trimmed text ('' for anything else). */
    const text = (x: unknown) =>
      typeof x === 'string' || typeof x === 'number' ? String(x).trim() : ''
    const models = (
      Array.isArray(o['models']) ? o['models'].map(text) : text(o['models']).split(',')
    )
      .map((x) => x.trim())
      .filter(Boolean)
    const opts: Record<string, string> = {}
    for (const k of INSTANCE_KEYS.slice(5)) {
      if (o[k] !== undefined && o[k] !== null) {
        opts[k] = text(o[k])
      }
    }
    out[id] = {
      id,
      api: o['api'] as Api,
      endpoint: text(o['endpoint']).replace(/\/+$/, ''),
      key: text(o['key']),
      models: [...new Set(models)],
      label: text(o['label']) || id,
      opts,
    }
  }
  return { instances: out, errors }
}

/**
 * Install the named instances (`plugins.config.llm.instances`); returns what was wrong with them.
 */
export function setInstances(raw: unknown): string[] {
  const r = parseInstances(raw)
  instances = r.instances
  return r.errors
}

/** The instance with this id, if any (own keys only: "constructor" is not a provider). */
export const instanceOf = (id: string): Instance | undefined =>
  Object.hasOwn(instances, id) ? instances[id] : undefined

/** Every provider id: the built-in ones, then the named instances. */
export const providerIds = (): string[] => [...BUILTIN, ...Object.keys(instances)]

/** The variable-name prefix of a provider: AZURE, OPENAI, … or X_<ID> for an instance. */
export const prefixOf = (p: string): string =>
  instanceOf(p) ? `X_${p.toUpperCase().replace(/-/g, '_')}` : p.toUpperCase()

/**
 * The value of a virtual variable (`X_<ID>_…`) of a named instance, or undefined when the name is
 * not one.
 */
function virtual(name: string): string | undefined {
  for (const inst of Object.values(instances)) {
    const pre = prefixOf(inst.id) + '_'
    if (!name.startsWith(pre)) {
      continue
    }
    const o = inst.opts
    switch (name.slice(pre.length)) {
      case 'API_ENDPOINT':
        return inst.endpoint
      case 'API_KEY':
        return inst.key
      case 'API_MODEL':
        return inst.models[0] ?? ''
      case 'API_MODELS':
        return inst.models.join(',')
      case 'API_STYLE':
        return inst.api === 'openai-responses' ? 'responses' : ''
      case 'REASONING_SUMMARY':
        return o['reasoningSummary'] ?? ''
      case 'MAX_OUTPUT_TOKENS':
        return o['maxOutputTokens'] ?? ''
      case 'MAX_TOKENS':
        return o['maxTokens'] ?? ''
      case 'VERSION':
        return o['version'] ?? ''
      case 'CACHE':
        return o['cache'] ?? ''
      case 'CACHE_TTL':
        return o['cacheTtl'] ?? ''
      case 'THINKING_DISPLAY':
        return o['thinkingDisplay'] ?? ''
      case 'INCLUDE_THOUGHTS':
        return o['includeThoughts'] ?? ''
      default:
        return ''
    }
  }
  return undefined
}

/** A setting by its variable name, trimmed ('' when unset). */
export const setting = (name: string): string => virtual(name) ?? String(lookup(name) ?? '').trim()
const env = setting

/**
 * Connection details each provider needs (by variable name). They are used only here (server
 * side); the browser never sees the key.
 */
export const REQUIRED: Record<string, string[]> = {
  azure: ['AZURE_API_ENDPOINT', 'AZURE_API_KEY', 'AZURE_API_VERSION', 'AZURE_API_MODEL'],
  openai: ['OPENAI_API_ENDPOINT', 'OPENAI_API_KEY', 'OPENAI_API_MODEL'],
  gemini: ['GEMINI_API_KEY', 'GEMINI_API_MODEL'], // GEMINI_API_ENDPOINT is optional
  anthropic: ['ANTHROPIC_API_KEY', 'ANTHROPIC_API_MODEL'], // ANTHROPIC_API_ENDPOINT is optional
}

/** Endpoints used when <P>_API_ENDPOINT is unset. */
const DEFAULT_ENDPOINT: Record<string, string> = {
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
  anthropic: 'https://api.anthropic.com',
}

/** Base URL of a provider (env, else its default), without a trailing slash. */
const endpointFor = (p: string): string =>
  (env(`${prefixOf(p)}_API_ENDPOINT`) || DEFAULT_ENDPOINT[p] || '').replace(/\/+$/, '')

/** Comma-separated environment variable as a trimmed, non-empty list. */
const list = (name: string) =>
  env(name)
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)

/**
 * What a provider still needs: names of required environment variables that are not set, or for
 * a named instance the settings (`instances.<id>.key`, …) it lacks.
 */
export function missing(p: string): string[] {
  const inst = instanceOf(p)
  if (!inst) {
    return (Object.hasOwn(REQUIRED, p) ? REQUIRED[p] || [] : []).filter((n) => !env(n))
  }
  const need: string[] = []
  if (!inst.endpoint && !(inst.api === 'gemini-generate' || inst.api === 'anthropic-messages')) {
    need.push('endpoint')
  }
  if (!inst.key && inst.api !== 'openai-chat') {
    need.push('key')
  }
  if (!inst.models.length) {
    need.push('models')
  }
  return need.map((n) => `instances.${p}.${n}`)
}

/**
 * Models the UI may pick: <P>_API_MODEL (default, first) plus optional comma-separated
 * <P>_API_MODELS. For Azure these are deployment names.
 */
const modelsFor = (p: string): string[] => {
  const P = prefixOf(p)
  return [...new Set([env(`${P}_API_MODEL`), ...list(`${P}_API_MODELS`)].filter(Boolean))]
}

/** Reasoning effort levels the UI offers. */
// TODO: Should come from provider or should be provider specific
export const EFFORTS = ['minimal', 'low', 'medium', 'high']

/** Configuration status of one provider (never includes keys). */
export interface ProviderInfo {
  ok: boolean
  missing: string[]
  endpoint: string
  model: string
  models: string[]
  /** named instances only: its label and upstream API */
  label?: string
  api?: Api
}

/**
 * Per-provider configuration status for the UI (never includes keys).
 */
export function status(): Record<string, ProviderInfo> {
  const out: Wire = {}
  for (const p of providerIds()) {
    const m = missing(p)
    const inst = instanceOf(p)
    out[p] = {
      ok: m.length === 0,
      missing: m,
      endpoint: endpointFor(p),
      model: env(`${prefixOf(p)}_API_MODEL`),
      models: modelsFor(p),
      ...(inst ? { label: inst.label, api: inst.api } : {}),
    }
  }
  return out
}

// ---- API selection ------------------------------------------------------------------------

/** Is this model a Claude deployment (served through the Messages API)? */
const isAnthropicModel = (model: string): boolean =>
  /^claude/i.test(model) || list('AZURE_ANTHROPIC_MODELS').includes(model)

/**
 * Which upstream API serves this provider/model.
 */
export function apiFor(provider: string, model: string): Api {
  const P = prefixOf(provider)
  const inst = instanceOf(provider)
  if (inst) {
    return inst.api
  }
  if (provider === 'anthropic') {
    return 'anthropic-messages'
  }
  if (provider === 'gemini') {
    return 'gemini-generate'
  }
  if (provider === 'azure' && isAnthropicModel(model)) {
    return 'anthropic-messages'
  }
  if (list(`${P}_RESPONSES_MODELS`).includes(model)) {
    return 'openai-responses'
  }
  return env(`${P}_API_STYLE`).toLowerCase() === 'responses' ? 'openai-responses' : 'openai-chat'
}

// ---- shared helpers -----------------------------------------------------------------------

/** JSON.parse that returns {} instead of throwing. */
const safeJson = (x: any) => {
  try {
    return JSON.parse(x || '{}')
  } catch {
    return {}
  }
}

/** Plain text of an OpenAI message content (string or parts). */
const textOf = (content: any) =>
  typeof content === 'string'
    ? content
    : (content || []).map((p: any) => (p?.type === 'text' ? p.text || '' : '')).join('')

/** Tool result content as a string. */
const toolOutput = (c: any) => (typeof c === 'string' ? c : JSON.stringify(c ?? ''))

/** This adapter's own reasoning blocks from an assistant message (foreign ones are dropped). */
const ownBlocks = (m: any, types: any) =>
  (Array.isArray(m.thinking_blocks) ? m.thinking_blocks : []).filter((b: any) =>
    types.includes(b?.type),
  )

/** Wrap a delta as one OpenAI-style SSE data frame. */
const frame = (delta: any) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`
/** An SSE frame with only usage (OpenAI's final chunk). */
const usageFrame = (usage: any) => `data: ${JSON.stringify({ choices: [], usage })}\n\n`
/** An SSE frame carrying an upstream error. */
const errorFrame = (message: string) =>
  `data: ${JSON.stringify({ error: { message: message || 'Upstream error' } })}\n\n`

/**
 * Line-splitting SSE transform: each complete `data:` JSON line goes to `handle`, whose string
 * result is emitted. The tail is flushed at end of stream, so a final unterminated line is not lost;
 * then `end()` (optional) may emit closing frames.
 */
function sseTransform(
  handle: (event: any) => string | null | undefined | void,
  end?: () => string,
): Transform {
  const dec = new StringDecoder('utf8')
  let buf = ''
  /** One SSE line: its `data:` JSON through `handle`, or '' for anything else. */
  const run = (raw: any) => {
    const line = raw.trim()
    if (!line.startsWith('data:')) {
      return ''
    }
    let j
    try {
      j = JSON.parse(line.slice(5))
    } catch {
      return ''
    }
    return (j && handle(j)) || ''
  }
  return new Transform({
    /** Split the chunk into lines; the last, incomplete one waits for more. */
    transform(chunk, _enc, cb) {
      buf += dec.write(chunk)
      const lines = buf.split('\n')
      buf = lines.pop() ?? ''
      cb(null, lines.map(run).join(''))
    },
    /** End of stream: the unterminated tail, then `end()`'s closing frames. */
    flush(cb) {
      const rest = (buf + dec.end()).split('\n').map(run).join('')
      buf = ''
      cb(null, rest + (end?.() || ''))
    },
  })
}

// ---- Claude on Azure (Microsoft Foundry): Messages API ------------------------------------
// Claude deployments are NOT served on the OpenAI chat/completions route; they use Anthropic's
// Messages API at {resource}.services.ai.azure.com/anthropic/v1/messages.

/** Older models only support manual thinking budgets; newer ones (4.6+, 5.x) use adaptive + effort. */
const isLegacyThinking = (model: string): boolean =>
  /^claude-(?:opus|sonnet|haiku)-4(?:-[015])?(?:-\d{8})?$|^claude-3/i.test(model)

/** The variable-name prefix of a provider's Claude settings (AZURE_ANTHROPIC, ANTHROPIC, X_<ID>). */
const anthropicPrefix = (provider: string): string =>
  provider === 'azure' ? 'AZURE_ANTHROPIC' : prefixOf(provider)

/**
 * Base URL of the Messages API: Anthropic and named instances use their endpoint (without a
 * trailing `/v1` or `/v1/messages`); Azure's is derived from AZURE_API_ENDPOINT unless
 * AZURE_ANTHROPIC_ENDPOINT overrides it.
 */
function anthropicBase(provider = 'azure') {
  if (provider !== 'azure') {
    return endpointFor(provider).replace(/\/v1(\/messages)?$/, '')
  }
  const override = env('AZURE_ANTHROPIC_ENDPOINT')
  let u =
    override ||
    new URL(env('AZURE_API_ENDPOINT')).origin.replace(
      /\.(openai|cognitiveservices)\.azure\.com/,
      '.services.ai.azure.com',
    )
  u = u.replace(/\/+$/, '').replace(/\/v1\/messages$/, '')
  return /\/anthropic$/.test(u) ? u : u + '/anthropic'
}

/** Convert one OpenAI message part (text / image_url) to an Anthropic content block. */
function convertPart(p: any) {
  if (p?.type === 'text') {
    return p.text ? { type: 'text', text: p.text } : null
  }
  if (p?.type === 'image_url') {
    const url = p.image_url?.url || ''
    const m = /^data:(image\/[\w+.-]+);base64,(.+)$/s.exec(url)
    if (m) {
      return { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } }
    }
    if (/^https?:\/\//.test(url)) {
      return { type: 'image', source: { type: 'url', url } }
    }
  }
  return null
}

/**
 * Translate an OpenAI-style request into an Anthropic Messages API body.
 */
function toAnthropic(input: any, model: any, A = 'AZURE_ANTHROPIC') {
  const system = []
  const messages: any[] = []
  /** Append content blocks, merging into the previous message when the role repeats. */
  const push = (role: any, parts: any) => {
    const last = messages.at(-1)
    if (last && last.role === role) {
      const all = [...last.content, ...parts]
      // tool_result blocks must lead a user message (stable: order within each group is kept)
      last.content = [
        ...all.filter((p) => p.type === 'tool_result'),
        ...all.filter((p) => p.type !== 'tool_result'),
      ]
    } else {
      messages.push({ role, content: parts })
    }
  }

  let maxTokens = Number(env(`${A}_MAX_TOKENS`)) || 16000
  const body: Wire = { model, stream: true }
  let thinkingOn = false
  if (EFFORTS.includes(input.reasoning_effort)) {
    const effort = input.reasoning_effort
    if (isLegacyThinking(model)) {
      const budget =
        ({ minimal: 1024, low: 2048, medium: 8192, high: 16384 } as Record<string, number>)[
          effort
        ] ?? 8192
      body.thinking = { type: 'enabled', budget_tokens: budget }
      maxTokens = Math.max(maxTokens, budget + 4096) // max_tokens must exceed the budget
      thinkingOn = true
    } else {
      if (effort !== 'minimal') {
        // Newer models default to display "omitted" (empty thinking text). Ask for summaries
        // unless overridden; AZURE_ANTHROPIC_THINKING_DISPLAY=omitted restores the old behaviour.
        body.thinking = {
          type: 'adaptive',
          display: env(`${A}_THINKING_DISPLAY`) || 'summarized',
        }
        thinkingOn = true
      }
      body.output_config = { effort: effort === 'minimal' ? 'low' : effort }
    }
  } else if (typeof input.temperature === 'number') {
    body.temperature = Math.min(1, Math.max(0, input.temperature))
  }

  for (const m of input.messages || []) {
    if (m.role === 'tool') {
      push('user', [
        {
          type: 'tool_result',
          tool_use_id: m.tool_call_id,
          content: toolOutput(m.content),
          ...(m.is_error ? { is_error: true } : {}),
        },
      ])
      continue
    }
    let parts =
      typeof m.content === 'string'
        ? m.content
          ? [{ type: 'text', text: m.content }]
          : []
        : (m.content || []).map(convertPart).filter(Boolean)
    if (m.role === 'system' || m.role === 'developer') {
      system.push(parts.map((p: any) => p.text || '').join('\n'))
      continue
    }
    if (m.role === 'assistant') {
      if (m.tool_calls?.length) {
        parts.push(
          ...m.tool_calls.map((tc: any) => ({
            type: 'tool_use',
            id: tc.id,
            name: tc.function.name,
            input: safeJson(tc.function.arguments),
          })),
        )
      }
      // thinking blocks (with signatures) must come first and be replayed unchanged
      const blocks = thinkingOn ? ownBlocks(m, ['thinking', 'redacted_thinking']) : []
      if (blocks.length) {
        parts = [...blocks, ...parts]
      }
    }
    if (!parts.length) {
      continue
    } // Anthropic rejects empty content (e.g. a previously failed reply)
    push(m.role === 'assistant' ? 'assistant' : 'user', parts)
  }
  while (messages.length && messages[0].role !== 'user') {
    messages.shift()
  }

  body.messages = messages
  if (system.join('').trim()) {
    body.system = system.join('\n\n')
  }
  if (Array.isArray(input.tools) && input.tools.length) {
    body.tools = input.tools.map((t: any) => ({
      name: t.function.name,
      description: t.function.description || '',
      input_schema: t.function.parameters || { type: 'object', properties: {} },
    }))
  }
  body.max_tokens = maxTokens
  addCacheBreakpoints(body, A)
  return body
}

/**
 * Prompt caching for Claude: up to 3 of the 4 allowed `cache_control` breakpoints, on the last
 * tool definition, the system prompt and the last content block of the conversation. Requests are
 * prefix-matched (tools -> system -> messages), so each agent step reads everything up to the
 * previous step's tail from cache and only writes the new turn. Content shorter than the model's
 * minimum (1024-4096 tokens) is simply not cached; the breakpoints cost nothing then.
 *
 * AZURE_ANTHROPIC_CACHE=off disables it; AZURE_ANTHROPIC_CACHE_TTL=1h asks for the 1-hour cache
 * (writes cost 2x instead of 1.25x; worth it for agent runs with long tool waits).
 */
function addCacheBreakpoints(body: any, A = 'AZURE_ANTHROPIC') {
  if (/^(off|0|false|no)$/i.test(env(`${A}_CACHE`))) {
    return
  }
  const ttl = env(`${A}_CACHE_TTL`)
  const mark = () => ({ type: 'ephemeral', ...(ttl === '1h' ? { ttl: '1h' } : {}) })
  if (body.tools?.length) {
    body.tools.at(-1).cache_control = mark()
  }
  if (typeof body.system === 'string') {
    body.system = [{ type: 'text', text: body.system, cache_control: mark() }]
  }
  // last block that may carry cache_control (thinking blocks may not)
  const last = body.messages.at(-1)
  const block = last?.content.findLast(
    (b: any) =>
      b.type !== 'thinking' && b.type !== 'redacted_thinking' && (b.type !== 'text' || b.text),
  )
  if (block) {
    block.cache_control = mark()
  }
}

/**
 * Stream transform: Anthropic SSE in, OpenAI-style chunks out
 * (`{choices:[{delta:{content|reasoning_content|tool_calls|thinking_block}}]}`).
 */
export function anthropicToOpenAI() {
  const blocks: Wire = {} // block index -> thinking block being accumulated
  const toolIdx: Wire = {} // block index -> OpenAI tool_calls index
  const toolHasArgs: Wire = {} // block index -> saw any argument JSON
  let nTools = 0
  const usage: Wire = { prompt_tokens: 0, completion_tokens: 0 }
  return sseTransform((j: any) => {
    switch (j.type) {
      case 'message_start': {
        // input is split into uncached + cache reads + cache writes; the window sees all three
        const u = j.message?.usage || {}
        const cached = u.cache_read_input_tokens || 0
        const written = u.cache_creation_input_tokens || 0
        usage.prompt_tokens = (u.input_tokens || 0) + cached + written
        usage.completion_tokens = u.output_tokens || 0
        if (cached || written) {
          // cache_write_tokens is not an OpenAI field; the UI shows it for Claude
          usage.prompt_tokens_details = { cached_tokens: cached, cache_write_tokens: written }
        }
        return ''
      }
      case 'message_delta':
        if (j.usage?.output_tokens != null) {
          usage.completion_tokens = j.usage.output_tokens
        }
        usage.total_tokens = usage.prompt_tokens + usage.completion_tokens
        return usageFrame(usage)
      case 'content_block_start': {
        const cb = j.content_block || {}
        if (cb.type === 'tool_use') {
          const ti = nTools++
          toolIdx[j.index] = ti
          toolHasArgs[j.index] = false
          return frame({
            tool_calls: [
              {
                index: ti,
                id: cb.id,
                type: 'function',
                function: { name: cb.name, arguments: '' },
              },
            ],
          })
        }
        if (cb.type === 'thinking') {
          blocks[j.index] = {
            type: 'thinking',
            thinking: cb.thinking || '',
            signature: cb.signature || '',
          }
        }
        if (cb.type === 'redacted_thinking') {
          blocks[j.index] = { type: 'redacted_thinking', data: cb.data }
        }
        return ''
      }
      case 'content_block_delta': {
        const d = j.delta || {}
        if (d.type === 'text_delta') {
          return frame({ content: d.text })
        }
        if (d.type === 'thinking_delta') {
          if (blocks[j.index]) {
            blocks[j.index].thinking += d.thinking
          }
          return d.thinking ? frame({ reasoning_content: d.thinking }) : ''
        }
        if (d.type === 'signature_delta' && blocks[j.index]) {
          blocks[j.index].signature = d.signature
        }
        if (d.type === 'input_json_delta') {
          if (!d.partial_json) {
            return ''
          }
          toolHasArgs[j.index] = true
          return frame({
            tool_calls: [{ index: toolIdx[j.index] ?? 0, function: { arguments: d.partial_json } }],
          })
        }
        return ''
      }
      case 'content_block_stop': {
        if (j.index in toolIdx) {
          // a no-argument tool call streams no JSON at all; give the client valid "{}"
          const out = toolHasArgs[j.index]
            ? ''
            : frame({ tool_calls: [{ index: toolIdx[j.index], function: { arguments: '{}' } }] })
          delete toolIdx[j.index]
          return out
        }
        const b = blocks[j.index]
        if (!b) {
          return ''
        }
        delete blocks[j.index]
        return frame({ thinking_block: b }) // the client must replay these verbatim with tool results
      }
      case 'error':
        return errorFrame(j.error?.message)
      case 'message_stop':
        return 'data: [DONE]\n\n'
      default:
        return ''
    }
  })
}

// ---- OpenAI Responses API -----------------------------------------------------------------
// Stateless use (store:false): reasoning is returned encrypted and replayed by the client as
// thinking_blocks of type "reasoning", which keeps chain-of-thought across tool calls.

/** OpenAI message content -> Responses input content (string, or input_text / input_image parts). */
function toResponsesContent(content: any) {
  if (typeof content === 'string') {
    return content
  }
  return (content || [])
    .map((p: any) => {
      if (p?.type === 'text') {
        return p.text ? { type: 'input_text', text: p.text } : null
      }
      if (p?.type === 'image_url' && p.image_url?.url) {
        return {
          type: 'input_image',
          image_url: p.image_url.url,
          ...(p.image_url.detail ? { detail: p.image_url.detail } : {}),
        }
      }
      return null
    })
    .filter(Boolean)
}

/**
 * Translate an OpenAI Chat-style request into a Responses API body.
 */
function toResponses(input: any, model: any, P: any) {
  const instructions = []
  const items = []
  const reasoning = EFFORTS.includes(input.reasoning_effort)
  for (const m of input.messages || []) {
    if (m.role === 'system' || m.role === 'developer') {
      const t = textOf(m.content)
      if (t) {
        instructions.push(t)
      }
    } else if (m.role === 'tool') {
      items.push({
        type: 'function_call_output',
        call_id: m.tool_call_id,
        output: toolOutput(m.content),
      })
    } else if (m.role === 'assistant') {
      if (reasoning) {
        items.push(...ownBlocks(m, ['reasoning'])) // must precede the calls they led to
      }
      const text = textOf(m.content)
      if (text) {
        items.push({ role: 'assistant', content: text })
      }
      for (const tc of m.tool_calls || []) {
        items.push({
          type: 'function_call',
          call_id: tc.id,
          name: tc.function.name,
          arguments: tc.function.arguments || '{}',
        })
      }
    } else {
      const content = toResponsesContent(m.content)
      if (content.length) {
        items.push({ role: 'user', content })
      }
    }
  }

  const body: Wire = { model, input: items, stream: true, store: false }
  if (instructions.length) {
    body.instructions = instructions.join('\n\n')
  }
  if (reasoning) {
    body.reasoning = {
      effort: input.reasoning_effort,
      summary: env(`${P}_REASONING_SUMMARY`) || 'auto', // "none" to switch summaries off
    }
    if (body.reasoning.summary === 'none') {
      delete body.reasoning.summary
    }
    body.include = ['reasoning.encrypted_content']
  } else if (typeof input.temperature === 'number') {
    body.temperature = input.temperature
  }
  if (Array.isArray(input.tools) && input.tools.length) {
    body.tools = input.tools.map((t: any) => ({
      type: 'function',
      name: t.function.name,
      description: t.function.description || '',
      parameters: t.function.parameters || { type: 'object', properties: {} },
      strict: false, // Responses defaults to strict, which rejects most hand-written schemas
    }))
  }
  const max = Number(env(`${P}_MAX_OUTPUT_TOKENS`))
  if (max > 0) {
    body.max_output_tokens = max
  }
  return body
}

/**
 * Stream transform: Responses API SSE in, OpenAI Chat-style chunks out. Reasoning items arrive as
 * `thinking_block` deltas, usage as a final usage frame.
 */
export function responsesToOpenAI() {
  const toolIdx: Wire = {} // output_index -> OpenAI tool_calls index
  const toolHasArgs: Wire = {}
  let nTools = 0
  return sseTransform((j: any) => {
    switch (j.type) {
      case 'response.output_text.delta':
        return j.delta ? frame({ content: j.delta }) : ''
      case 'response.reasoning_summary_text.delta':
      case 'response.reasoning_text.delta':
        return j.delta ? frame({ reasoning_content: j.delta }) : ''
      case 'response.reasoning_summary_part.added':
        return j.summary_index > 0 ? frame({ reasoning_content: '\n\n' }) : ''
      case 'response.output_item.added': {
        const it = j.item || {}
        if (it.type !== 'function_call') {
          return ''
        }
        const ti = nTools++
        toolIdx[j.output_index] = ti
        toolHasArgs[j.output_index] = Boolean(it.arguments)
        return frame({
          tool_calls: [
            {
              index: ti,
              id: it.call_id,
              type: 'function',
              function: { name: it.name, arguments: it.arguments || '' },
            },
          ],
        })
      }
      case 'response.function_call_arguments.delta':
        if (!j.delta) {
          return ''
        }
        toolHasArgs[j.output_index] = true
        return frame({
          tool_calls: [{ index: toolIdx[j.output_index] ?? 0, function: { arguments: j.delta } }],
        })
      case 'response.output_item.done': {
        const it = j.item || {}
        if (it.type === 'reasoning') {
          const { status: _s, ...block } = it
          return frame({ thinking_block: block })
        }
        if (
          it.type === 'function_call' &&
          !toolHasArgs[j.output_index] &&
          j.output_index in toolIdx
        ) {
          return frame({
            tool_calls: [
              { index: toolIdx[j.output_index], function: { arguments: it.arguments || '{}' } },
            ],
          })
        }
        return ''
      }
      case 'response.completed':
      case 'response.incomplete': {
        const u = j.response?.usage || {}
        const usage: Wire = {
          prompt_tokens: u.input_tokens || 0,
          completion_tokens: u.output_tokens || 0,
          total_tokens: u.total_tokens || (u.input_tokens || 0) + (u.output_tokens || 0),
        }
        if (u.input_tokens_details?.cached_tokens) {
          usage.prompt_tokens_details = { cached_tokens: u.input_tokens_details.cached_tokens }
        }
        if (u.output_tokens_details?.reasoning_tokens) {
          usage.completion_tokens_details = {
            reasoning_tokens: u.output_tokens_details.reasoning_tokens,
          }
        }
        return usageFrame(usage) + 'data: [DONE]\n\n'
      }
      case 'response.failed':
        return errorFrame(j.response?.error?.message || 'Response failed')
      case 'error':
        return errorFrame(j.message || j.error?.message)
      default:
        return ''
    }
  })
}

// ---- Google Gemini API: generateContent ---------------------------------------------------
// Native API (not the OpenAI-compat layer) so thought signatures survive tool calls: Gemini 3+
// rejects (HTTP 400) a function call of the current turn sent back without its thoughtSignature.
// The stream adapter collects the signatures into one {type:'gemini_signatures'} thinking block
// per reply; toGemini() puts them back on the matching functionCall / text parts.

/** Validator bypass for function calls whose signature we do not have (foreign model, old log). */
const SKIP_SIGNATURE = 'skip_thought_signature_validator'

/** Gemini 2.x models take a token budget; 3+ take thinkingLevel. 1.x / 2.0 do not think. */
const geminiGen = (model: any) => {
  const m = /gemini-(\d+(?:\.\d+)?)/i.exec(model)
  return m ? Number(m[1]) : 99 // unknown names (aliases, tunes): assume a current model
}

/** generationConfig.thinkingConfig for an effort ('' = model default, thoughts still shown). */
function geminiThinking(model: any, effort: any, P = 'GEMINI') {
  const gen = geminiGen(model)
  if (gen < 2.5) {
    return undefined
  }
  const out: Wire = {}
  if (!/^(off|0|false|no)$/i.test(env(`${P}_INCLUDE_THOUGHTS`))) {
    out.includeThoughts = true
  }
  if (EFFORTS.includes(effort)) {
    const pro = /pro/i.test(model)
    if (gen < 3) {
      // 2.5 Pro cannot switch thinking off (minimum 128); Flash can (0)
      out.thinkingBudget = (
        { minimal: pro ? 128 : 0, low: 1024, medium: 8192, high: 24576 } as Record<string, number>
      )[effort]
      if (out.thinkingBudget === 0) {
        delete out.includeThoughts
      }
    } else {
      // Pro models reject "minimal"
      out.thinkingLevel = effort === 'minimal' && pro ? 'low' : effort
    }
  }
  return Object.keys(out).length ? out : undefined
}

/** OpenAI message part -> Gemini part (text / inline image). Remote image URLs are dropped. */
function toGeminiPart(p: any) {
  if (p?.type === 'text') {
    return p.text ? { text: p.text } : null
  }
  if (p?.type === 'image_url') {
    const m = /^data:([\w/+.-]+);base64,(.+)$/s.exec(p.image_url?.url || '')
    if (m) {
      return { inlineData: { mimeType: m[1], data: m[2] } }
    }
  }
  return null
}

/** Tool output as a functionResponse.response object (must be a JSON object). */
function toolResponse(content: any, isError: any) {
  const text = toolOutput(content)
  if (isError) {
    return { error: text }
  }
  const j = safeJson(text)
  return j && typeof j === 'object' && !Array.isArray(j) && Object.keys(j).length
    ? j
    : { result: text }
}

/**
 * Translate an OpenAI-style request into a Gemini generateContent body.
 */
function toGemini(input: any, model: any, P = 'GEMINI') {
  const system = []
  const contents: any[] = []
  const names: Wire = {} // tool_call_id -> function name (functionResponse needs the name)
  /** Add parts to the contents, merging into the previous content of the same role. */
  const push = (role: any, parts: any) => {
    const last = contents.at(-1)
    if (last && last.role === role) {
      last.parts.push(...parts) // parallel function responses go in one content
    } else {
      contents.push({ role, parts })
    }
  }
  const strict = geminiGen(model) >= 3

  for (const m of input.messages || []) {
    if (m.role === 'system' || m.role === 'developer') {
      const t = textOf(m.content)
      if (t) {
        system.push(t)
      }
      continue
    }
    if (m.role === 'tool') {
      const name = names[m.tool_call_id] || m.name || 'tool'
      push('user', [
        {
          functionResponse: {
            name,
            ...(m.tool_call_id && !m.tool_call_id.startsWith('gem_') ? { id: m.tool_call_id } : {}),
            response: toolResponse(m.content, m.is_error),
          },
        },
      ])
      continue
    }
    if (m.role === 'assistant') {
      // signatures only replay into the model that made them
      const sig = ownBlocks(m, ['gemini_signatures']).find((b: any) => b.model === model) || {}
      const calls = sig.calls || {}
      const parts = []
      const text = textOf(m.content)
      if (text) {
        parts.push({ text, ...(sig.text ? { thoughtSignature: sig.text } : {}) })
      } else if (sig.text && !m.tool_calls?.length) {
        parts.push({ text: '', thoughtSignature: sig.text })
      }
      ;(m.tool_calls || []).forEach((tc: any, i: number) => {
        names[tc.id] = tc.function.name
        const s = calls[tc.id] || (strict && i === 0 ? SKIP_SIGNATURE : '')
        parts.push({
          functionCall: {
            name: tc.function.name,
            args: safeJson(tc.function.arguments),
            ...(tc.id && !tc.id.startsWith('gem_') ? { id: tc.id } : {}),
          },
          ...(s ? { thoughtSignature: s } : {}),
        })
      })
      if (parts.length) {
        push('model', parts)
      }
      continue
    }
    const parts =
      typeof m.content === 'string'
        ? m.content
          ? [{ text: m.content }]
          : []
        : (m.content || []).map(toGeminiPart).filter(Boolean)
    if (parts.length) {
      push('user', parts)
    }
  }
  while (contents.length && contents[0].role !== 'user') {
    contents.shift()
  }

  const body: Wire = { contents }
  if (system.join('').trim()) {
    body.systemInstruction = { parts: [{ text: system.join('\n\n') }] }
  }
  if (Array.isArray(input.tools) && input.tools.length) {
    body.tools = [
      {
        functionDeclarations: input.tools.map((t: any) => ({
          name: t.function.name,
          description: t.function.description || '',
          // full JSON Schema (the older `parameters` field rejects additionalProperties, $ref, ...)
          parametersJsonSchema: t.function.parameters || { type: 'object', properties: {} },
        })),
      },
    ]
  }
  const gc: Wire = {}
  const thinking = geminiThinking(model, input.reasoning_effort, P)
  if (thinking) {
    gc.thinkingConfig = thinking
  }
  // Gemini 3 is tuned for temperature 1; only send one when no effort is chosen (as elsewhere)
  if (!EFFORTS.includes(input.reasoning_effort) && typeof input.temperature === 'number') {
    gc.temperature = Math.min(2, Math.max(0, input.temperature))
  }
  const max = Number(env(`${P}_MAX_OUTPUT_TOKENS`))
  if (max > 0) {
    gc.maxOutputTokens = max
  }
  if (Object.keys(gc).length) {
    body.generationConfig = gc
  }
  return body
}

/** Finish reasons that mean "no usable answer" when nothing was produced. */
const GEMINI_BAD_FINISH = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'MALFORMED_FUNCTION_CALL',
  'UNEXPECTED_TOOL_CALL',
  'OTHER',
])

/**
 * Stream transform: Gemini SSE (`alt=sse`, one GenerateContentResponse per event) in, OpenAI-style
 * chunks out. Each functionCall arrives whole, so it becomes one complete tool_calls delta.
 */
export function geminiToOpenAI(model = ''): Transform {
  const sig: Wire = { type: 'gemini_signatures', model, calls: {}, text: '' }
  let nTools = 0
  let produced = false
  let usage: any = null
  let failed = ''
  /** One Gemini stream chunk to OpenAI-style SSE frames (text, tool calls, usage, errors). */
  const handle = (j: any) => {
    if (j.error) {
      failed = j.error.message || 'Gemini error'
      return errorFrame(failed)
    }
    if (j.promptFeedback?.blockReason) {
      failed = `Prompt blocked by Gemini: ${j.promptFeedback.blockReason}`
      return errorFrame(failed)
    }
    let out = ''
    const u = j.usageMetadata
    if (u) {
      const thoughts = u.thoughtsTokenCount || 0
      usage = {
        prompt_tokens: (u.promptTokenCount || 0) + (u.toolUsePromptTokenCount || 0),
        completion_tokens: (u.candidatesTokenCount || 0) + thoughts,
      }
      usage.total_tokens = u.totalTokenCount || usage.prompt_tokens + usage.completion_tokens
      if (u.cachedContentTokenCount) {
        usage.prompt_tokens_details = { cached_tokens: u.cachedContentTokenCount }
      }
      if (thoughts) {
        usage.completion_tokens_details = { reasoning_tokens: thoughts }
      }
    }
    const cand = j.candidates?.[0]
    for (const p of cand?.content?.parts || []) {
      if (p.functionCall) {
        const id = p.functionCall.id || `gem_${Date.now().toString(36)}_${nTools}`
        if (p.thoughtSignature) {
          sig.calls[id] = p.thoughtSignature
        }
        produced = true
        out += frame({
          tool_calls: [
            {
              index: nTools++,
              id,
              type: 'function',
              function: {
                name: p.functionCall.name,
                arguments: JSON.stringify(p.functionCall.args || {}),
              },
            },
          ],
        })
        continue
      }
      if (p.thoughtSignature) {
        sig.text = p.thoughtSignature // the last text part's signature wins
      }
      if (!p.text) {
        continue
      }
      if (p.thought) {
        out += frame({ reasoning_content: p.text })
      } else {
        produced = true
        out += frame({ content: p.text })
      }
    }
    const fr = cand?.finishReason
    if (fr && !produced && GEMINI_BAD_FINISH.has(fr)) {
      failed = `Gemini stopped without an answer (finishReason ${fr})`
      out += errorFrame(failed)
    }
    return out
  }
  return sseTransform(handle, () =>
    failed
      ? ''
      : // signatures (replayed on the next request), final usage, done
        (Object.keys(sig.calls).length || sig.text ? frame({ thinking_block: sig }) : '') +
        (usage ? usageFrame(usage) : '') +
        'data: [DONE]\n\n',
  )
}

// ---- request building ---------------------------------------------------------------------

/** The HTTP request for one upstream call (and which stream adapter its reply needs). */
export interface Upstream {
  url: string
  headers: Record<string, string>
  body: Wire
  /** the model actually used (Gemini) */
  model?: string
  anthropic?: boolean
  responses?: boolean
  gemini?: boolean
}

/**
 * Build the upstream HTTP request for a provider.
 *
 * @throws {Error} (status 400) when the model is not in the allowed list
 */
export function upstream(provider: string, input: Wire): Upstream {
  const P = prefixOf(provider)
  const inst = instanceOf(provider)
  const base = env(`${P}_API_ENDPOINT`).replace(/\/+$/, '')
  const key = env(`${P}_API_KEY`)
  const models = modelsFor(provider)
  const model = input.model || models[0]
  if (!models.includes(model)) {
    throw Object.assign(
      new Error(`Model "${model}" is not allowed. Allowed: ${models.join(', ')}`),
      { status: 400 },
    )
  }
  const api = apiFor(provider, model)
  if (api === 'gemini-generate') {
    return {
      gemini: true,
      model, // the model actually used (the default when none was asked for)
      // key in a header, not ?key=, so it never shows up in logged URLs
      url: `${endpointFor(provider)}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: toGemini(input, model, P),
    }
  }
  const authHeaders: Record<string, string> =
    provider === 'azure'
      ? { 'Content-Type': 'application/json', 'api-key': key }
      : {
          'Content-Type': 'application/json',
          ...(key || !inst ? { Authorization: `Bearer ${key}` } : {}),
        }

  if (api === 'anthropic-messages') {
    return {
      anthropic: true,
      url: `${anthropicBase(provider)}/v1/messages`,
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': key,
        'anthropic-version': env(`${anthropicPrefix(provider)}_VERSION`) || '2023-06-01',
      },
      body: toAnthropic(input, model, anthropicPrefix(provider)),
    }
  }

  if (api === 'openai-responses') {
    let url = `${base}/responses`
    if (provider === 'azure') {
      // v1 GA surface needs no api-version; dated versions use the legacy route
      const ver = env('AZURE_API_VERSION')
      url = /^(v1|latest|preview)$/i.test(ver)
        ? `${base}/openai/v1/responses${/^preview$/i.test(ver) ? '?api-version=preview' : ''}`
        : `${base}/openai/responses?api-version=${encodeURIComponent(ver)}`
    }
    return { responses: true, url, headers: authHeaders, body: toResponses(input, model, P) }
  }

  // openai-chat
  const body: Wire = { ...input }
  delete body.model
  if (body.stream) {
    body.stream_options = { include_usage: true } // otherwise streamed replies carry no usage
  }
  // client-only fields (thinking blocks, error flag) are not part of the OpenAI schema
  body.messages = (body.messages || []).map(({ thinking_blocks, is_error, ...m }: Wire) => m)
  // Reasoning models reject temperature, so effort wins when both are present.
  if (EFFORTS.includes(body.reasoning_effort)) {
    delete body.temperature
  } else {
    delete body.reasoning_effort
  }

  if (provider === 'azure') {
    const ver = env('AZURE_API_VERSION')
    return {
      url: `${base}/openai/deployments/${encodeURIComponent(model)}/chat/completions?api-version=${encodeURIComponent(ver)}`,
      headers: authHeaders,
      body,
    }
  }
  return { url: `${base}/chat/completions`, headers: authHeaders, body: { ...body, model } }
}
