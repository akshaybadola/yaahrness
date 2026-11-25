/**
 * Provider details for the llm plugin: which environment variables each provider needs, the model
 * lists, and the translation of OpenAI-style requests into Claude's Messages API (and the stream
 * back).
 *
 * Example:
 *   missing('azure')                     // ['AZURE_API_KEY', ...] when not configured
 *   const { url, headers, body } = upstream('openai', { model: 'gpt-x', messages, stream: true })
 *   readable.pipe(anthropicToOpenAI())   // Claude SSE -> OpenAI-style SSE chunks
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
 *
 * @param {string} p  provider id
 * @returns {string[]}
 */
const modelsFor = (p) => {
  const P = p.toUpperCase()
  const extra = env(`${P}_API_MODELS`)
    .split(',')
    .map((x) => x.trim())
  return [...new Set([env(`${P}_API_MODEL`), ...extra].filter(Boolean))]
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

// ---- Claude on Azure (Microsoft Foundry) --------------------------------------------------
// Claude deployments are NOT served on the OpenAI chat/completions route; they use Anthropic's
// Messages API at {resource}.services.ai.azure.com/anthropic/v1/messages. The UI keeps speaking
// OpenAI-style, so we translate the request here and translate the SSE stream back.
/** Is this model a Claude deployment (served through the Messages API)? */
const isAnthropicModel = (model) =>
  /^claude/i.test(model) ||
  env('AZURE_ANTHROPIC_MODELS')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
    .includes(model)

/** Older models only support manual thinking budgets; newer ones (4.6+, 5.x) use adaptive + effort. */
const isLegacyThinking = (model) =>
  /^claude-(?:opus|sonnet|haiku)-4(?:-[015])?(?:-\d{8})?$|^claude-3/i.test(model)

/**
 * Base URL of the Anthropic-compatible endpoint (derived from AZURE_API_ENDPOINT unless
 * AZURE_ANTHROPIC_ENDPOINT overrides it).
 *
 * @returns {string}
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

/**
 * Convert one OpenAI message part (text / image_url) to an Anthropic content block.
 *
 * @param {object} p
 * @returns {object | null} null for empty or unsupported parts
 */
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

/** JSON.parse that returns {} instead of throwing. */
const safeJson = (x) => {
  try {
    return JSON.parse(x || '{}')
  } catch {
    return {}
  }
}

/**
 * Translate an OpenAI-style request into an Anthropic Messages API body (system prompt, role
 * alternation, tool_use/tool_result blocks, thinking settings).
 *
 * @param {object} input  `{messages, tools, reasoning_effort, temperature}`
 * @param {string} model
 * @returns {object} request body
 */
function toAnthropic(input, model) {
  const system = []
  const messages = []
  /** Append content blocks as a message, merging into the previous one when the role repeats. */
  const push = (role, parts) => {
    const last = messages.at(-1)
    if (last && last.role === role) {
      last.content.push(...parts)
    } // roles must alternate
    else {
      messages.push({ role, content: parts })
    }
  }

  // Decide thinking first: thinking blocks may only be replayed when thinking is on.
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
        body.thinking = { type: 'adaptive' }
        // Newer models omit thinking text unless asked: AZURE_ANTHROPIC_THINKING_DISPLAY=summarized
        if (env('AZURE_ANTHROPIC_THINKING_DISPLAY')) {
          body.thinking.display = env('AZURE_ANTHROPIC_THINKING_DISPLAY')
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
          content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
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
    if (m.role === 'system') {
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
      if (thinkingOn && m.thinking_blocks?.length) {
        parts = [...m.thinking_blocks, ...parts]
      }
    }
    if (!parts.length) {
      continue
    } // Anthropic rejects empty content (e.g. a previously failed reply)
    push(m.role, parts)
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
  return body
}

/**
 * Create a stream transform: Anthropic SSE in, OpenAI-style chunks out
 * (`{choices:[{delta:{content|reasoning_content|tool_calls|thinking_block}}]}`).
 *
 * @returns {Transform}
 */
export function anthropicToOpenAI() {
  const dec = new StringDecoder('utf8')
  let buf = ''
  const blocks = {} // block index -> thinking block being accumulated
  const toolIdx = {} // block index -> OpenAI tool_calls index
  let nTools = 0
  const usage = { prompt_tokens: 0, completion_tokens: 0 }
  /** Wrap a delta as one OpenAI-style SSE data frame. */
  const frame = (delta) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`
  /** Translate one SSE line from Anthropic into zero or one OpenAI-style frames. */
  const handle = (line) => {
    if (!line.startsWith('data:')) {
      return ''
    }
    let j
    try {
      j = JSON.parse(line.slice(5))
    } catch {
      return ''
    }
    switch (j.type) {
      case 'message_start': {
        // input is split into uncached + cache reads + cache writes; the window sees all three
        const u = j.message?.usage || {}
        const cached = u.cache_read_input_tokens || 0
        usage.prompt_tokens = (u.input_tokens || 0) + cached + (u.cache_creation_input_tokens || 0)
        usage.completion_tokens = u.output_tokens || 0
        if (cached) {
          usage.prompt_tokens_details = { cached_tokens: cached }
        }
        return ''
      }
      case 'message_delta':
        if (j.usage?.output_tokens != null) {
          usage.completion_tokens = j.usage.output_tokens
        }
        usage.total_tokens = usage.prompt_tokens + usage.completion_tokens
        return `data: ${JSON.stringify({ choices: [], usage })}\n\n`
      case 'content_block_start': {
        const cb = j.content_block || {}
        if (cb.type === 'tool_use') {
          const ti = nTools++
          toolIdx[j.index] = ti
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
          return frame({ reasoning_content: d.thinking })
        }
        if (d.type === 'signature_delta' && blocks[j.index]) {
          blocks[j.index].signature = d.signature
        }
        if (d.type === 'input_json_delta') {
          return frame({
            tool_calls: [{ index: toolIdx[j.index] ?? 0, function: { arguments: d.partial_json } }],
          })
        }
        return ''
      }
      case 'content_block_stop': {
        const b = blocks[j.index]
        if (!b) {
          return ''
        }
        delete blocks[j.index]
        return frame({ thinking_block: b }) // the client must replay these verbatim with tool results
      }
      case 'error':
        return `data: ${JSON.stringify({ error: { message: j.error?.message || 'Upstream error' } })}\n\n`
      case 'message_stop':
        return 'data: [DONE]\n\n'
      default:
        return ''
    }
  }
  return new Transform({
    /** Split incoming bytes into lines and translate each complete line. */
    transform(chunk, _enc, cb) {
      buf += dec.write(chunk)
      const lines = buf.split('\n')
      buf = lines.pop()
      cb(null, lines.map((l) => handle(l.trim())).join(''))
    },
  })
}

/**
 * Build the upstream HTTP request for a provider.
 *
 * @param {string} provider  "azure" or "openai"
 * @param {object} input  OpenAI-style request (`model`, `messages`, `tools`, ...)
 * @returns {{url: string, headers: object, body: object, anthropic?: boolean}}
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
  if (provider === 'azure' && isAnthropicModel(model)) {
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
      headers: { 'Content-Type': 'application/json', 'api-key': key },
      body,
    }
  }
  return {
    url: `${base}/chat/completions`,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: { ...body, model },
  }
}
