/**
 * localStorage helpers and the default chat settings.
 *
 * Example:
 *   save(KEYS.settings, { ...DEFAULT_SETTINGS, tools: 'ask' })
 *   load(KEYS.settings, DEFAULT_SETTINGS)    // the saved object, or the fallback
 *   uid()                                    // "lq3k9x2f8a1b"
 */

/** localStorage keys. */
export const KEYS = {
  convs: 'chatui.conversations.v1', // legacy: chats now live on the server; kept only to offer an import
  settings: 'chatui.settings.v1',
  active: 'chatui.active.v1',
  paneWidth: 'chatui.paneWidth.v1',
  paneCollapsed: 'chatui.paneCollapsed.v1', // right side pane folded to its icon rail
  paneState: 'chatui.paneState.v1', // per chat: {active, props: {id: props}, saved: {id: state}}
  sideCollapsed: 'chatui.sideCollapsed.v1', // left chat list folded to its rail (desktop)
  pluginsOpen: 'chatui.pluginsOpen.v1', // left sidebar: per-session plugin switches expanded
}

/**
 * Read and parse a stored value.
 *
 * @param {string} key
 * @param {any} fallback  returned when missing, invalid or storage is unavailable
 * @returns {any}
 */
export function load(key, fallback) {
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
 * @param {string} key
 * @param {any} value
 * @returns {boolean} false when the write failed (quota, private mode)
 */
export function save(key, value) {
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
 *
 * @returns {string}
 */
export const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 10)

/** Settings used until the user changes them. */
export const DEFAULT_SETTINGS = {
  provider: 'azure', // 'azure' | 'openai' | 'gemini' — connection details come from env vars on the server
  models: { azure: '', openai: '', gemini: '' }, // selected model/deployment per provider ('' = server default)
  effort: '', // reasoning effort: '' (omit) | minimal | low | medium | high
  tools: 'off', // code-execution tools: 'off' | 'ask' (confirm each call) | 'auto'
  systemPrompt: '',
  temperature: '', // empty = omit (some models reject it)
}
