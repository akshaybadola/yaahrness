/**
 * The browser's provider choices (plugins/ui-web/web/src/settings.ts): named instances of the llm
 * plugin are offered with their label, unset built-in providers are hidden, and a default that
 * the server has not set up gives way to one it has.
 *
 * Example:
 *   REPO=$PWD timeout 120 node --test tests/ui-providers.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  isProvider,
  mergeSettings,
  overlay,
  providerChoices,
  providerLabel,
  usableProvider,
} from '../plugins/ui-web/web/src/settings.ts'

const config = {
  azure: { ok: false, missing: ['AZURE_API_KEY'] },
  openai: { ok: false, missing: ['OPENAI_API_KEY'] },
  gemini: { ok: false, missing: ['GEMINI_API_KEY'] },
  anthropic: { ok: true, missing: [] },
  llama: { ok: true, missing: [], label: 'Shared llama', api: 'openai-chat' },
  mine: { ok: false, missing: ['instances.mine.key'], label: 'mine' },
}

test('providerChoices: instances, set-up built-ins and the current one; all built-ins before the status', () => {
  assert.deepEqual(providerChoices(config, 'anthropic'), ['anthropic', 'llama', 'mine'])
  assert.deepEqual(providerChoices(config, 'azure'), ['azure', 'anthropic', 'llama', 'mine'])
  assert.deepEqual(providerChoices(null, 'azure'), ['azure', 'openai', 'gemini', 'anthropic'])
})

test('providerLabel: built-in names, the instance label, else the id', () => {
  assert.equal(providerLabel('anthropic', config), 'Anthropic')
  assert.equal(providerLabel('llama', config), 'Shared llama')
  assert.equal(providerLabel('ghost', config), 'ghost')
  assert.equal(providerLabel('llama'), 'llama')
})

test('usableProvider: keeps a set-up provider, else the first instance that is, else a built-in one', () => {
  assert.equal(usableProvider(config, 'anthropic'), 'anthropic')
  assert.equal(usableProvider(config, 'azure'), 'llama')
  assert.equal(
    usableProvider({ azure: config.azure, gemini: { ok: true, missing: [] } }, 'azure'),
    'gemini',
  )
  assert.equal(usableProvider({ azure: config.azure }, 'azure'), 'azure')
  assert.equal(usableProvider(null, 'azure'), 'azure')
})

test('settings keep an instance id and its model', () => {
  assert.equal(isProvider('llama'), true)
  assert.equal(isProvider('Bad Id'), false)
  assert.equal(isProvider(7), false)
  const d = mergeSettings({ provider: 'llama', models: { llama: 'q' } })
  assert.equal(d.provider, 'llama')
  const o = overlay(d, { provider: 'llama', model: 'q2' })
  assert.equal(o.models.llama, 'q2')
  assert.equal(mergeSettings({ provider: 'x y' }).provider, 'azure')
})

test('names that exist on every object are not providers', () => {
  assert.equal(isProvider('constructor'), false)
  assert.equal(isProvider('tostring'), true)
  assert.equal(providerLabel('constructor', config), 'constructor')
})
