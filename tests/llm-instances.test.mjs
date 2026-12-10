/**
 * Named provider instances and the native Anthropic provider (plugins/llm/provider.ts): the
 * parsing of `plugins.config.llm.instances`, the request each `api` produces, status without
 * keys, and the built-in providers staying as they were.
 *
 * Example:
 *   REPO=$PWD timeout 120 node --test tests/llm-instances.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  apiFor,
  missing,
  parseInstances,
  providerIds,
  setInstances,
  status,
  upstream,
} from '../plugins/llm/provider.ts'

Object.assign(process.env, {
  OPENAI_API_ENDPOINT: 'https://api.example/v1',
  OPENAI_API_KEY: 'sk-openai',
  OPENAI_API_MODEL: 'gpt-x',
  ANTHROPIC_API_KEY: 'sk-ant-native',
  ANTHROPIC_API_MODEL: 'claude-sonnet-5-5',
})

const msgs = [{ role: 'user', content: 'hi' }]

test.beforeEach(() => {
  setInstances(undefined)
})

test('parseInstances: ids, apis, unknown keys and bad shapes are named, good entries kept', () => {
  const r = parseInstances({
    vllm: { api: 'openai-chat', endpoint: 'https://h/v1/', key: 'k', models: 'a, b', label: 'V' },
    openai: { api: 'openai-chat' },
    'Bad Id': { api: 'openai-chat' },
    odd: { api: 'soap' },
    extra: { api: 'openai-chat', nope: 1 },
    list: [],
  })
  assert.deepEqual(Object.keys(r.instances), ['vllm'])
  assert.equal(r.instances.vllm.endpoint, 'https://h/v1')
  assert.deepEqual(r.instances.vllm.models, ['a', 'b'])
  assert.equal(r.errors.length, 5)
  assert.match(r.errors.join('\n'), /llm\.instances\.odd: api must be one of/)
  assert.match(r.errors.join('\n'), /unknown setting nope/)
  assert.deepEqual(parseInstances('x').errors.length, 1)
})

test('an openai-chat instance: its own endpoint and key, the model list, no collision with openai', () => {
  setInstances({
    llama: {
      api: 'openai-chat',
      endpoint: 'http://127.0.0.1:9980/v1',
      key: 'hgs_t',
      models: ['q'],
    },
  })
  assert.deepEqual(providerIds(), ['azure', 'openai', 'gemini', 'anthropic', 'llama'])
  const u = upstream('llama', { model: 'q', messages: msgs, stream: true })
  assert.equal(u.url, 'http://127.0.0.1:9980/v1/chat/completions')
  assert.equal(u.headers.Authorization, 'Bearer hgs_t')
  assert.equal(u.body.model, 'q')
  const o = upstream('openai', { messages: msgs })
  assert.equal(o.url, 'https://api.example/v1/chat/completions')
  assert.equal(o.headers.Authorization, 'Bearer sk-openai')
  assert.throws(() => upstream('llama', { model: 'other', messages: msgs }), /not allowed/)
})

test('an instance without a key sends no Authorization; other apis need one', () => {
  setInstances({
    open: { api: 'openai-chat', endpoint: 'https://h/v1', models: ['m'] },
    resp: { api: 'openai-responses', endpoint: 'https://h/v1', models: ['m'] },
  })
  assert.equal('Authorization' in upstream('open', { messages: msgs }).headers, false)
  assert.deepEqual(missing('open'), [])
  assert.deepEqual(missing('resp'), ['instances.resp.key'])
})

test('openai-responses, anthropic-messages and gemini-generate instances build their own requests', () => {
  setInstances({
    r: {
      api: 'openai-responses',
      endpoint: 'https://h/v1',
      key: 'k',
      models: ['m'],
      maxOutputTokens: 77,
    },
    c: {
      api: 'anthropic-messages',
      endpoint: 'https://h/c/',
      key: 'ck',
      models: ['claude-x'],
      maxTokens: 123,
      version: '2024-01-01',
      cache: 'off',
    },
    g: { api: 'gemini-generate', endpoint: 'https://h/g', key: 'gk', models: ['gemini-3-flash'] },
  })
  assert.equal(apiFor('r', 'm'), 'openai-responses')
  const r = upstream('r', { messages: msgs })
  assert.equal(r.url, 'https://h/v1/responses')
  assert.equal(r.responses, true)
  assert.equal(r.body.max_output_tokens, 77)
  const c = upstream('c', { messages: msgs })
  assert.equal(c.url, 'https://h/c/v1/messages')
  assert.equal(c.headers['x-api-key'], 'ck')
  assert.equal(c.headers['anthropic-version'], '2024-01-01')
  assert.equal(c.body.max_tokens, 123)
  assert.equal(JSON.stringify(c.body).includes('cache_control'), false)
  const g = upstream('g', { messages: msgs })
  assert.equal(g.url, 'https://h/g/models/gemini-3-flash:streamGenerateContent?alt=sse')
  assert.equal(g.headers['x-goog-api-key'], 'gk')
})

test('native anthropic: api.anthropic.com, x-api-key, prompt caching on by default', () => {
  assert.equal(apiFor('anthropic', 'claude-sonnet-5-5'), 'anthropic-messages')
  const u = upstream('anthropic', { messages: msgs })
  assert.equal(u.url, 'https://api.anthropic.com/v1/messages')
  assert.equal(u.headers['x-api-key'], 'sk-ant-native')
  assert.equal(u.headers['anthropic-version'], '2023-06-01')
  assert.equal(u.body.model, 'claude-sonnet-5-5')
  assert.equal(u.body.max_tokens, 16000)
  assert.equal(JSON.stringify(u.body).includes('cache_control'), true)
  assert.equal(u.anthropic, true)
})

test('status lists instances with label and api, and never a key', () => {
  setInstances({
    llama: {
      api: 'openai-chat',
      endpoint: 'http://x/v1',
      key: 'SECRET-TOKEN',
      models: ['q'],
      label: 'Shared llama',
    },
  })
  const s = status()
  assert.equal(s.llama.ok, true)
  assert.equal(s.llama.label, 'Shared llama')
  assert.equal(s.llama.api, 'openai-chat')
  assert.equal(s.anthropic.ok, true)
  assert.equal(JSON.stringify(s).includes('SECRET-TOKEN'), false)
  assert.equal(JSON.stringify(s).includes('sk-ant-native'), false)
})

test('an instance that is removed is forgotten', () => {
  setInstances({ x: { api: 'openai-chat', endpoint: 'https://a/v1', models: ['m'] } })
  setInstances(undefined)
  assert.throws(() => upstream('x', { messages: msgs }), /(Cannot|undefined|not allowed)/)
})
