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
import type { EffortOption, FlatSettings, Provider, Settings, UiEvent } from './types.ts'

/* eslint-disable @typescript-eslint/no-explicit-any -- saved settings come from localStorage and
   the log: mergeSettings checks every field */

/** LLM providers the server's llm plugin knows, with their display names. */
export const PROVIDER_LABELS: Record<Provider, string> = {
  azure: 'Azure OpenAI',
  openai: 'OpenAI-compatible',
  gemini: 'Google Gemini',
}
export const PROVIDER_IDS = Object.keys(PROVIDER_LABELS) as Provider[]

/** Is it a provider this UI knows? */
export const isProvider = (x: unknown): x is Provider => PROVIDER_IDS.includes(x as Provider)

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
