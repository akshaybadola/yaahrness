/**
 * Chat settings: the browser defaults (a model per provider, kept in localStorage) and the flat
 * per-session form (`agent-loop.settings` events, sent with each message), and the conversion
 * between them. No React, so tests import it.
 *
 * Example:
 *   const defaults = mergeSettings(load(KEYS.settings, {}))      // unknown values -> defaults
 *   const settings = overlay(defaults, sessionSettingsOf(events)) // the open chat's settings
 *   api.postEvent(id, 'agent-loop.settings', flatten(settings))
 */
import { DEFAULT_SETTINGS } from './storage.ts'
import type { LlmConfig } from './api.ts'
import type { EffortOption, FlatSettings, Provider, Settings, UiEvent } from './types.ts'

/* eslint-disable @typescript-eslint/no-explicit-any -- saved settings come from localStorage and
   the log: mergeSettings checks every field */

/** The llm plugin's built-in providers, with their display names. */
export const PROVIDER_LABELS: Record<Provider, string> = {
  azure: 'Azure OpenAI',
  openai: 'OpenAI-compatible',
  gemini: 'Google Gemini',
  anthropic: 'Anthropic',
}
export const PROVIDER_IDS: Provider[] = Object.keys(PROVIDER_LABELS)

/** Is it a provider id (a built-in one or a named instance)? The server rejects unknown ones. */
export const isProvider = (x: unknown): x is Provider =>
  typeof x === 'string' && /^[a-z][a-z0-9-]{0,30}$/.test(x) && !(x in {})

/**
 * The name of a provider: the built-in label, else the instance's `label` from GET /llm/config,
 * else its id.
 *
 * Example: providerLabel('vllm', { vllm: { ok: true, missing: [], label: 'My vLLM' } }) // 'My vLLM'
 */
export const providerLabel = (id: Provider, config?: LlmConfig | null): string =>
  (Object.hasOwn(PROVIDER_LABELS, id) ? PROVIDER_LABELS[id] : undefined) ??
  config?.[id]?.label ??
  id

/**
 * The providers to offer: the instances and every built-in one that is set up (and the one in
 * use); the built-in ones until the server's status is known.
 *
 * Example: providerChoices({ azure: { ok: false, missing: ['X'] }, llama: { ok: true, missing: [] } }, 'azure')
 */
export function providerChoices(
  config: LlmConfig | null | undefined,
  current: Provider,
): Provider[] {
  if (!config) {
    return PROVIDER_IDS
  }
  return Object.keys(config).filter(
    (id) => !PROVIDER_IDS.includes(id) || config[id]?.ok || id === current,
  )
}

/**
 * The provider to use once the server's status is known: the current one when it is set up, else
 * the first that is (instances before built-in ones, so a shared llama wins over an unset Azure).
 */
export function usableProvider(config: LlmConfig | null | undefined, current: Provider): Provider {
  if (!config || config[current]?.ok) {
    return current
  }
  const ok = Object.keys(config).filter((id) => config[id]?.ok)
  return ok.find((id) => !PROVIDER_IDS.includes(id)) ?? ok[0] ?? current
}

/** Options of the reasoning-effort picker: [value, label]. */
export const EFFORT_OPTIONS: readonly EffortOption[] = [
  ['', 'Reasoning: default'],
  ['off', 'Reasoning: off'],
  ['minimal', 'Reasoning: minimal'],
  ['low', 'Reasoning: low'],
  ['medium', 'Reasoning: medium'],
  ['high', 'Reasoning: high'],
  ['max', 'Reasoning: max'],
]

/** Is it a value of the effort picker ('' = default)? */
export const isEffort = (x: unknown): x is string => EFFORT_OPTIONS.some(([v]) => v === x)

/**
 * Normalise saved settings (unknown values fall back to defaults).
 *
 * @param s  settings from localStorage
 * @returns complete settings object
 */
export function mergeSettings(s: any): Settings {
  return {
    provider: isProvider(s?.provider) ? s.provider : 'azure',
    systemPrompt: s?.systemPrompt ?? DEFAULT_SETTINGS.systemPrompt,
    temperature: s?.temperature ?? DEFAULT_SETTINGS.temperature,
    models: { ...DEFAULT_SETTINGS.models, ...(s?.models || {}) },
    // every picker value (it kept only minimal..high: "off" and "max" snapped back to default
    // and were never sent)
    effort: isEffort(s?.effort) ? s.effort : '',
    tools: s?.tools === 'ask' || s?.tools === 'auto' ? s.tools : 'off',
  }
}

/**
 * The settings a session last used: its newest `agent-loop.settings` override or the settings
 * stored with its newest user message (which already include older overrides).
 *
 * @returns flat {provider, model, effort, ...} or null for a fresh session
 */
export function sessionSettingsOf(events: UiEvent[]): Partial<FlatSettings> | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]
    if (!e) {
      continue
    }
    if (e.kind === 'agent-loop.settings') {
      return e.payload
    }
    if (e.kind === 'user' && e.payload?.settings) {
      return e.payload.settings
    }
  }
  return null
}

/**
 * Overlay a session's flat settings onto the browser defaults (which keep a model per provider).
 *
 * @param defaults  mergeSettings() shape
 * @param s  flat session settings
 * @returns mergeSettings() shape
 */
export function overlay(defaults: Settings, s: Partial<FlatSettings> | null): Settings {
  if (!s) {
    return defaults
  }
  const provider = isProvider(s.provider) ? s.provider : defaults.provider
  const merged = mergeSettings({ ...defaults, ...s, provider })
  if (s.model !== undefined) {
    merged.models = { ...merged.models, [provider]: s.model }
  }
  return merged
}

/** mergeSettings() shape -> the flat per-session form. */
export const flatten = (s: Settings): FlatSettings => ({
  provider: s.provider,
  model: s.models[s.provider] || '',
  effort: s.effort,
  temperature: s.temperature,
  tools: s.tools,
  systemPrompt: s.systemPrompt,
})
