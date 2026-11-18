/**
 * llm plugin: the "llm" service, a streaming chat client for Azure OpenAI, OpenAI-compatible
 * endpoints and Claude on Azure. The API key never leaves the server.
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
import { anthropicToOpenAI, missing, REQUIRED, status, upstream } from './provider.js'
import { sendJson } from '../../kernel/util.js'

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

/**
 * service "llm":
 *   stream({ provider, model, effort, temperature, messages, tools, signal })
 *     -> async iterator of { content, reasoning } deltas, then ONE final { toolCalls, thinkingBlocks, usage }
 *   messages / tools are OpenAI-style (tools: [{type:'function', function:{name,description,parameters}}]).
 *   Assistant messages may carry `thinking_blocks` (Claude); tool results are {role:'tool', tool_call_id, content}.
 *   Throws on upstream errors. Aborting `signal` cancels the upstream request.
 */
async function* stream({ provider, model, effort, temperature, messages, tools, signal }) {
  if (!REQUIRED[provider]) {
    throw new Error(`Unknown provider "${provider}"`)
  }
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
  const { url, headers, body, anthropic } = upstream(provider, input)
  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal })
  if (!res.ok) {
    let detail = await res.text().catch(() => '')
    try {
      const j = JSON.parse(detail)
      detail = j.error?.message || j.message || detail
    } catch {}
    throw new Error(detail || `${res.status} ${res.statusText}`)
  }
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
    }
    return
  }
  let readable = Readable.fromWeb(res.body)
  if (anthropic) {
    readable = readable.pipe(anthropicToOpenAI())
  }
  const calls = []
  const thinkingBlocks = []
  let usage
  for await (const j of sseData(readable)) {
    if (j.error) {
      throw new Error(j.error.message || 'Stream error')
    }
    if (j.usage) {
      usage = j.usage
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
  yield { toolCalls: calls.filter((c) => c && c.name), thinkingBlocks, usage }
}

export default {
  /**
   * Plugin entry point: provides the "llm" service and GET /config.
   *
   * @param {object} k  kernel API object
   */
  setup(k) {
    k.services.provide('llm', { stream, status })
    k.http.route('GET', '/config', (req, res) => sendJson(res, 200, status()))
  },
}
