/**
 * localStorage helpers and the default chat settings.
 *
 * Example:
 *   save(KEYS.settings, { ...DEFAULT_SETTINGS, tools: 'ask' })
 *   load(KEYS.settings, DEFAULT_SETTINGS)    // the saved object, or the fallback
 *   uid()                                    // "lq3k9x2f8a1b"
 */

import type { Settings } from './types.ts'

/** localStorage keys. */
export const KEYS = {
  convs: 'chatui.conversations.v1', // legacy: chats now live on the server; kept only to offer an import
  settings: 'chatui.settings.v1',
  active: 'chatui.active.v1',
  paneWidth: 'chatui.paneWidth.v1',
  paneCollapsed: 'chatui.paneCollapsed.v1', // right side pane folded to its icon rail
  paneState: 'chatui.paneState.v1', // per chat: {active, props: {id: props}, saved: {id: state}}
  sideCollapsed: 'chatui.sideCollapsed.v1', // left chat list folded to its rail (desktop)
  configFolded: 'chatui.configFolded.v1', // Config tab: groups folded ("Section/Group" -> true)
  pluginsOpen: 'chatui.pluginsOpen.v1', // left sidebar: per-session plugin switches expanded
}

/**
 * Read and parse a stored value.
 *
 * @param fallback  returned when missing, invalid or storage is unavailable
 */
export function load<T>(key: string, fallback: T): T {
  try {
    const value = localStorage.getItem(key)
    return value ? JSON.parse(value) : fallback
  } catch {
    return fallback
  }
}

/**
 * Store a value as JSON.
 *
 * @returns false when the write failed (quota, private mode)
 */
export function save(key: string, value: unknown): boolean {
  try {
    localStorage.setItem(key, JSON.stringify(value))
    return true
  } catch (error) {
    console.warn('localStorage write failed', error)
    return false
  }
}

/**
 * Create a short unique id.
 */
export const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 10)

/** Settings used until the user changes them. */
export const DEFAULT_SETTINGS: Settings = {
  provider: 'azure', // any provider id of GET /api/llm/config; the app switches to a configured one when this is not
  models: { azure: '', openai: '', gemini: '', anthropic: '' }, // selected model/deployment per provider ('' = server default)
  effort: '', // reasoning effort: '' (omit) | minimal | low | medium | high
  tools: 'off', // code-execution tools: 'off' | 'ask' (confirm each call) | 'auto'
  systemPrompt: '',
  temperature: '', // empty = omit (some models reject it)
}
