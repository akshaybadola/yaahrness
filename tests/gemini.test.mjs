/**
 * Gemini adapter (plugins/llm/provider.js): request translation, SSE translation, and thought
 * signatures round-tripping through `thinking_blocks`.
 *
 * Example:
 *   node --test tests/gemini.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { apiFor, geminiToOpenAI, status, upstream } from '../plugins/llm/provider.js'

Object.assign(process.env, {
  GEMINI_API_KEY: 'gk',
  GEMINI_API_MODEL: 'gemini-3-pro-preview',
  GEMINI_API_MODELS: 'gemini-2.5-flash',
})

/** Pipe SSE events through the transform; return the parsed OpenAI-style `data:` payloads. */
async function run(events, model = 'gemini-3-pro-preview') {
  const src = Readable.from(events.map((e) => `data: ${JSON.stringify(e)}\r\n\r\n`))
  let out = ''
  for await (const c of src.pipe(geminiToOpenAI(model))) {
    out += c
  }
  return out
    .split('\n')
    .filter((l) => l.startsWith('data: '))
    .map((l) => l.slice(6))
    .map((d) => (d === '[DONE]' ? d : JSON.parse(d)))
}

const tools = [
  {
    type: 'function',
    function: {
      name: 'ls',
      description: 'list',
      parameters: {
        type: 'object',
        properties: { p: { type: 'string' } },
        additionalProperties: false,
      },
    },
  },
]

test('status and API selection', () => {
  const s = status().gemini
  assert.equal(s.ok, true)
  assert.equal(s.endpoint, 'https://generativelanguage.googleapis.com/v1beta')
  assert.deepEqual(s.models, ['gemini-3-pro-preview', 'gemini-2.5-flash'])
  assert.equal(apiFor('gemini', 'x'), 'gemini-generate')
})

test('request: url, header key, system, tools, thinking level', () => {
  const r = upstream('gemini', {
    messages: [
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'hi' },
    ],
    tools,
    reasoning_effort: 'minimal',
    temperature: 0.3,
    stream: true,
  })
  assert.equal(r.gemini, true)
  assert.equal(r.model, 'gemini-3-pro-preview')
  assert.equal(
    r.url,
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro-preview:streamGenerateContent?alt=sse',
  )
  assert.equal(r.headers['x-goog-api-key'], 'gk')
  assert.deepEqual(r.body.systemInstruction, { parts: [{ text: 'be brief' }] })
  assert.deepEqual(r.body.contents, [{ role: 'user', parts: [{ text: 'hi' }] }])
  assert.equal(
    r.body.tools[0].functionDeclarations[0].parametersJsonSchema.additionalProperties,
    false,
  )
  // minimal -> low on Pro; temperature dropped when an effort is set
  assert.deepEqual(r.body.generationConfig, {
    thinkingConfig: { includeThoughts: true, thinkingLevel: 'low' },
  })
  const f = upstream('gemini', {
    model: 'gemini-2.5-flash',
    messages: [],
    reasoning_effort: 'medium',
  })
  assert.equal(f.body.generationConfig.thinkingConfig.thinkingBudget, 8192)
})

test('stream: thoughts, text, parallel calls, signatures, usage', async () => {
  const out = await run([
    { candidates: [{ content: { role: 'model', parts: [{ text: 'hmm', thought: true }] } }] },
    { candidates: [{ content: { role: 'model', parts: [{ text: 'Listing.' }] } }] },
    {
      candidates: [
        {
          content: {
            role: 'model',
            parts: [
              { functionCall: { name: 'ls', args: { p: '/' } }, thoughtSignature: 'SIG1' },
              { functionCall: { name: 'ls', args: {} } },
            ],
          },
          finishReason: 'STOP',
        },
      ],
      usageMetadata: {
        promptTokenCount: 10,
        candidatesTokenCount: 5,
        thoughtsTokenCount: 7,
        totalTokenCount: 22,
      },
    },
  ])
  const deltas = out.filter((d) => d.choices?.length).map((d) => d.choices[0].delta)
  assert.deepEqual(deltas[0], { reasoning_content: 'hmm' })
  assert.deepEqual(deltas[1], { content: 'Listing.' })
  const [c1, c2] = [deltas[2].tool_calls[0], deltas[3].tool_calls[0]]
  assert.equal(c1.index, 0)
  assert.equal(c2.index, 1)
  assert.equal(c1.function.arguments, '{"p":"/"}')
  assert.match(c1.id, /^gem_/)
  const block = deltas[4].thinking_block
  assert.equal(block.type, 'gemini_signatures')
  assert.equal(block.model, 'gemini-3-pro-preview')
  assert.deepEqual(block.calls, { [c1.id]: 'SIG1' })
  const usage = out.find((d) => d.usage).usage
  assert.equal(usage.prompt_tokens, 10)
  assert.equal(usage.completion_tokens, 12)
  assert.equal(usage.completion_tokens_details.reasoning_tokens, 7)
  assert.equal(out.at(-1), '[DONE]')

  // replay: signatures go back on the matching call; both responses merge into one user content
  const r = upstream('gemini', {
    messages: [
      { role: 'user', content: 'ls twice' },
      {
        role: 'assistant',
        content: 'Listing.',
        tool_calls: [c1, c2].map((c) => ({ id: c.id, type: 'function', function: c.function })),
        thinking_blocks: [block, { type: 'thinking', thinking: 'claude', signature: 'x' }],
      },
      { role: 'tool', tool_call_id: c1.id, content: '{"files":["a"]}' },
      { role: 'tool', tool_call_id: c2.id, content: 'plain text', is_error: true },
    ],
    tools,
  })
  const [, model, resp] = r.body.contents
  assert.equal(model.role, 'model')
  assert.deepEqual(model.parts[0], { text: 'Listing.' })
  assert.deepEqual(model.parts[1], {
    functionCall: { name: 'ls', args: { p: '/' } },
    thoughtSignature: 'SIG1',
  })
  assert.deepEqual(model.parts[2], { functionCall: { name: 'ls', args: {} } })
  assert.equal(resp.role, 'user')
  assert.deepEqual(resp.parts, [
    { functionResponse: { name: 'ls', response: { files: ['a'] } } },
    { functionResponse: { name: 'ls', response: { error: 'plain text' } } },
  ])
})

test('replay into another model: first call gets the validator bypass', () => {
  const r = upstream('gemini', {
    model: 'gemini-3-pro-preview',
    messages: [
      { role: 'user', content: 'x' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'ls', arguments: '{}' } }],
        thinking_blocks: [
          { type: 'gemini_signatures', model: 'gemini-2.5-flash', calls: { call_1: 'S' } },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'ok' },
    ],
  })
  const fc = r.body.contents[1].parts[0]
  assert.equal(fc.thoughtSignature, 'skip_thought_signature_validator')
  assert.equal(fc.functionCall.id, 'call_1') // real ids are passed through
  assert.equal(r.body.contents[2].parts[0].functionResponse.id, 'call_1')
})

test('stream: blocked prompt and empty safety stop become errors', async () => {
  const a = await run([{ promptFeedback: { blockReason: 'SAFETY' } }])
  assert.match(a[0].error.message, /blocked.*SAFETY/)
  assert.ok(!a.includes('[DONE]'))
  const b = await run([{ candidates: [{ finishReason: 'MALFORMED_FUNCTION_CALL' }] }])
  assert.match(b[0].error.message, /MALFORMED_FUNCTION_CALL/)
})
