export const KEYS = {
  convs: 'chatui.conversations.v1', // legacy: chats now live on the server; kept only to offer an import

  settings: 'chatui.settings.v1',
  active: 'chatui.active.v1',
}

export function load(key, fallback) {
  try {
    const v = localStorage.getItem(key)
    return v ? JSON.parse(v) : fallback
  } catch {
    return fallback
  }
}

export function save(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value))
    return true
  } catch (e) {
    console.warn('localStorage write failed', e)
    return false
  }
}

export const uid = () =>
  Date.now().toString(36) + Math.random().toString(36).slice(2, 10)

export const DEFAULT_SETTINGS = {
  provider: 'azure', // 'azure' | 'openai' — connection details come from env vars on the server
  models: { azure: '', openai: '' }, // selected model/deployment per provider ('' = server default)
  effort: '', // reasoning effort: '' (omit) | minimal | low | medium | high
  tools: 'off', // code-execution tools: 'off' | 'ask' (confirm each call) | 'auto'
  systemPrompt: '',
  temperature: '', // empty = omit (some models reject it)
}
