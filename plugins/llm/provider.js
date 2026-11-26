/**
 * Provider details for the llm plugin: which environment variables each provider needs, the model
 * lists, and one adapter per upstream API. The rest of the plugin speaks OpenAI Chat Completions
 * (requests and SSE chunks); each adapter translates the request out and the stream back.
 *
 * APIs:
 *   openai-chat         POST .../chat/completions          (default; also llama.cpp & co.)
 *   openai-responses    POST .../responses                 (<P>_API_STYLE=responses or <P>_RESPONSES_MODELS)
 *   anthropic-messages  POST .../anthropic/v1/messages     (Claude on Azure / Foundry)
 *
 * Example:
 *   missing('azure')                     // ['AZURE_API_KEY', ...] when not configured
 *   const { url, headers, body, anthropic, responses } = upstream('openai', { model, messages, stream: true })
 *   readable.pipe(anthropicToOpenAI())   // Claude SSE    -> OpenAI-style SSE chunks
 *   readable.pipe(responsesToOpenAI())   // Responses SSE -> OpenAI-style SSE chunks
 *
 * Reasoning state round-trips through `thinking_blocks` on assistant messages: Claude blocks are
 * {type:'thinking'|'redacted_thinking'}, Responses items are {type:'reasoning'} (encrypted). Each
 * adapter replays only its own kind, so switching models mid-conversation is safe.
 */
import { Transform } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import { env } from '../../kernel/util.js'

/**
 * Connection details come from the shell environment that launches the server. They are used only
 * here (server side); the browser never sees the key.
 */
// TODO: Should not be required but configurable
export const REQUIRED = {
  azure: ['AZURE_API_ENDPOINT', 'AZURE_API_KEY', 'AZURE_API_VERSION', 'AZURE_API_MODEL'],
  openai: ['OPENAI_API_ENDPOINT', 'OPENAI_API_KEY', 'OPENAI_API_MODEL'],
}

/** Comma-separated environment variable as a trimmed, non-empty list. */
const list = (name) =>
  env(name)
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)

/**
 * Names of required environment variables that are not set.
 *
 * @param {string} p  provider id ("azure" or "openai")
 * @returns {string[]}
 */
export const missing = (p) => (REQUIRED[p] || []).filter((n) => !env(n))

/**
 * Models the UI may pick: <P>_API_MODEL (default, first) plus optional comma-separated
 * <P>_API_MODELS. For Azure these are deployment names.
 */
const modelsFor = (p) => {
  const P = p.toUpperCase()
  return [...new Set([env(`${P}_API_MODEL`), ...list(`${P}_API_MODELS`)].filter(Boolean))]
}

/** Reasoning effort levels the UI offers. */
// TODO: Should come from provider or should be provider specific
export const EFFORTS = ['minimal', 'low', 'medium', 'high']

/**
 * Per-provider configuration status for the UI (never includes keys).
 *
 * @returns {Object<string, {ok: boolean, missing: string[], endpoint: string, model: string, models: string[]}>}
 */
export function status() {
  const out = {}
  for (const p of Object.keys(REQUIRED)) {
    const m = missing(p)
    out[p] = {
      ok: m.length === 0,
      missing: m,
      endpoint: env(`${p.toUpperCase()}_API_ENDPOINT`),
      model: env(`${p.toUpperCase()}_API_MODEL`),
      models: modelsFor(p),
    }
  }
  return out
}

// ---- API selection ------------------------------------------------------------------------

/** Is this model a Claude deployment (served through the Messages API)? */
const isAnthropicModel = (model) =>
  /^claude/i.test(model) || list('AZURE_ANTHROPIC_MODELS').includes(model)

/**
 * Which upstream API serves this provider/model.
 *
 * @param {string} provider
 * @param {string} model
 * @returns {'anthropic-messages'|'openai-responses'|'openai-chat'}
 */
export function apiFor(provider, model) {
  const P = provider.toUpperCase()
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
const safeJson = (x) => {
  try {
    return JSON.parse(x || '{}')
  } catch {
    return {}
  }
}

/** Plain text of an OpenAI message content (string or parts). */
const textOf = (content) =>
  typeof content === 'string'
    ? content
    : (content || []).map((p) => (p?.type === 'text' ? p.text || '' : '')).join('')

/** Tool result content as a string. */
const toolOutput = (c) => (typeof c === 'string' ? c : JSON.stringify(c ?? ''))

/** This adapter's own reasoning blocks from an assistant message (foreign ones are dropped). */
const ownBlocks = (m, types) =>
  (Array.isArray(m.thinking_blocks) ? m.thinking_blocks : []).filter((b) => types.includes(b?.type))

/** Wrap a delta as one OpenAI-style SSE data frame. */
const frame = (delta) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`
const usageFrame = (usage) => `data: ${JSON.stringify({ choices: [], usage })}\n\n`
const errorFrame = (message) =>
  `data: ${JSON.stringify({ error: { message: message || 'Upstream error' } })}\n\n`

/**
 * Line-splitting SSE transform: each complete `data:` JSON line goes to `handle`, whose string
 * result is emitted. The tail is flushed at end of stream, so a final unterminated line is not lost.
 *
 * @param {(event: object) => string} handle
 * @returns {Transform}
 */
function sseTransform(handle) {
  const dec = new StringDecoder('utf8')
  let buf = ''
  const run = (raw) => {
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
    transform(chunk, _enc, cb) {
      buf += dec.write(chunk)
      const lines = buf.split('\n')
      buf = lines.pop()
      cb(null, lines.map(run).join(''))
    },
    flush(cb) {
      const rest = (buf + dec.end()).split('\n').map(run).join('')
      buf = ''
      cb(null, rest)
    },
  })
}

// ---- Claude on Azure (Microsoft Foundry): Messages API ------------------------------------
// Claude deployments are NOT served on the OpenAI chat/completions route; they use Anthropic's
// Messages API at {resource}.services.ai.azure.com/anthropic/v1/messages.

/** Older models only support manual thinking budgets; newer ones (4.6+, 5.x) use adaptive + effort. */
const isLegacyThinking = (model) =>
  /^claude-(?:opus|sonnet|haiku)-4(?:-[015])?(?:-\d{8})?$|^claude-3/i.test(model)

/**
 * Base URL of the Anthropic-compatible endpoint (derived from AZURE_API_ENDPOINT unless
 * AZURE_ANTHROPIC_ENDPOINT overrides it).
 */
function anthropicBase() {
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
function convertPart(p) {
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
 *
 * @param {object} input  `{messages, tools, reasoning_effort, temperature}`
 * @param {string} model
 * @returns {object} request body
 */
function toAnthropic(input, model) {
  const system = []
  const messages = []
  /** Append content blocks, merging into the previous message when the role repeats. */
  const push = (role, parts) => {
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

  let maxTokens = Number(env('AZURE_ANTHROPIC_MAX_TOKENS')) || 16000
  const body = { model, stream: true }
  let thinkingOn = false
  if (EFFORTS.includes(input.reasoning_effort)) {
    const effort = input.reasoning_effort
    if (isLegacyThinking(model)) {
      const budget = { minimal: 1024, low: 2048, medium: 8192, high: 16384 }[effort]
      body.thinking = { type: 'enabled', budget_tokens: budget }
      maxTokens = Math.max(maxTokens, budget + 4096) // max_tokens must exceed the budget
      thinkingOn = true
    } else {
      if (effort !== 'minimal') {
        // Newer models default to display "omitted" (empty thinking text). Ask for summaries
        // unless overridden; AZURE_ANTHROPIC_THINKING_DISPLAY=omitted restores the old behaviour.
        body.thinking = {
          type: 'adaptive',
          display: env('AZURE_ANTHROPIC_THINKING_DISPLAY') || 'summarized',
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
      system.push(parts.map((p) => p.text || '').join('\n'))
      continue
    }
    if (m.role === 'assistant') {
      if (m.tool_calls?.length) {
        parts.push(
          ...m.tool_calls.map((tc) => ({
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
    body.tools = input.tools.map((t) => ({
      name: t.function.name,
      description: t.function.description || '',
      input_schema: t.function.parameters || { type: 'object', properties: {} },
    }))
  }
  body.max_tokens = maxTokens
  addCacheBreakpoints(body)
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
 *
 * @param {object} body  Messages API request body (modified in place)
 */
function addCacheBreakpoints(body) {
  if (/^(off|0|false|no)$/i.test(env('AZURE_ANTHROPIC_CACHE'))) {
    return
  }
  const ttl = env('AZURE_ANTHROPIC_CACHE_TTL')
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
    (b) => b.type !== 'thinking' && b.type !== 'redacted_thinking' && (b.type !== 'text' || b.text),
  )
  if (block) {
    block.cache_control = mark()
  }
}

/**
 * Stream transform: Anthropic SSE in, OpenAI-style chunks out
 * (`{choices:[{delta:{content|reasoning_content|tool_calls|thinking_block}}]}`).
 *
 * @returns {Transform}
 */
export function anthropicToOpenAI() {
  const blocks = {} // block index -> thinking block being accumulated
  const toolIdx = {} // block index -> OpenAI tool_calls index
  const toolHasArgs = {} // block index -> saw any argument JSON
  let nTools = 0
  const usage = { prompt_tokens: 0, completion_tokens: 0 }
  return sseTransform((j) => {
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
function toResponsesContent(content) {
  if (typeof content === 'string') {
    return content
  }
  return (content || [])
    .map((p) => {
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
 *
 * @param {object} input
 * @param {string} model  model id (Azure: deployment name)
 * @param {string} P  provider prefix for env lookups ("AZURE" / "OPENAI")
 * @returns {object}
 */
function toResponses(input, model, P) {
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

  const body = { model, input: items, stream: true, store: false }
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
    body.tools = input.tools.map((t) => ({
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
 *
 * @returns {Transform}
 */
export function responsesToOpenAI() {
  const toolIdx = {} // output_index -> OpenAI tool_calls index
  const toolHasArgs = {}
  let nTools = 0
  return sseTransform((j) => {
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
        const usage = {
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

// ---- request building ---------------------------------------------------------------------

/**
 * Build the upstream HTTP request for a provider.
 *
 * @param {string} provider  "azure" or "openai"
 * @param {object} input  OpenAI-style request (`model`, `messages`, `tools`, ...)
 * @returns {{url: string, headers: object, body: object, anthropic?: boolean, responses?: boolean}}
 *   `anthropic` / `responses`: pipe the stream through anthropicToOpenAI() / responsesToOpenAI()
 * @throws {Error} (status 400) when the model is not in the allowed list
 */
export function upstream(provider, input) {
  const P = provider.toUpperCase()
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
  const authHeaders =
    provider === 'azure'
      ? { 'Content-Type': 'application/json', 'api-key': key }
      : { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }

  if (api === 'anthropic-messages') {
    return {
      anthropic: true,
      url: `${anthropicBase()}/v1/messages`,
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': key,
        'anthropic-version': env('AZURE_ANTHROPIC_VERSION') || '2023-06-01',
      },
      body: toAnthropic(input, model),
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
  const body = { ...input }
  delete body.model
  if (body.stream) {
    body.stream_options = { include_usage: true } // otherwise streamed replies carry no usage
  }
  // client-only fields (thinking blocks, error flag) are not part of the OpenAI schema
  body.messages = (body.messages || []).map(({ thinking_blocks, is_error, ...m }) => m)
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
