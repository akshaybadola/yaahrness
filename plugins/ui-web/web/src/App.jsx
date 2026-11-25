/**
 * The chat application: session list, message list, composer, settings and the plumbing between
 * them and the kernel API. All chat state lives on the server (the session log); this component
 * only caches what it shows.
 *
 * Example:
 *   createRoot(document.getElementById('root')).render(<App />)   // see main.jsx
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Markdown from './Markdown.jsx'
import * as api from './api.js'
import ConfigEditor from './config/ConfigEditor.jsx'
import { fold, usageStats } from './events.js'
import { useSession } from './session.js'

/** Three bouncing dots: the model is working on a reply. */
function Dots() {
  return (
    <span className="dots" role="status" aria-label="Waiting for the model">
      <i />
      <i />
      <i />
    </span>
  )
}

/** Compact token count: 950, 12.3k, 1.05M. */
const fmtTok = (n) =>
  n >= 1e6
    ? `${(n / 1e6).toFixed(2)}M`
    : n >= 1e4
      ? `${Math.round(n / 1e3)}k`
      : n >= 1e3
        ? `${(n / 1e3).toFixed(1)}k`
        : `${n}`

/** Seconds with one decimal. */
const fmtSec = (ms) => `${(ms / 1000).toFixed(1)}s`

/**
 * One muted line above the input: last reply's tokens and timings, session totals, context use.
 *
 * @param {{stats: ReturnType<typeof usageStats>}} props
 */
function StatsLine({ stats }) {
  const l = stats.last
  if (!l) {
    return null
  }
  const parts = [
    `last ${fmtTok(l.in)} in${l.cached ? ` (${fmtTok(l.cached)} cached)` : ''} / ${fmtTok(l.out)} out`,
  ]
  const t = []
  if (l.ttftMs != null) {
    t.push(`${fmtSec(l.ttftMs)} to first token`)
  }
  if (l.totalMs != null) {
    t.push(`${fmtSec(l.totalMs)} total`)
  }
  if (l.tps) {
    t.push(`${l.tps.toFixed(1)} tok/s`)
  }
  if (t.length) {
    parts.push(t.join(', '))
  }
  if (stats.replies > 1) {
    parts.push(`session ${fmtTok(stats.totalIn)} in / ${fmtTok(stats.totalOut)} out`)
  }
  parts.push(
    l.window
      ? `context ${fmtTok(l.ctx)} / ${fmtTok(l.window)} (${Math.round((100 * l.ctx) / l.window)}%)`
      : `context ${fmtTok(l.ctx)}`,
  )
  return <div className="stats">{parts.join(' · ')}</div>
}
import ToolCard from './tools/ToolCard.jsx'
import PluginEvent from './PluginEvent.jsx'
import { MAX_IMAGES, fileToDataUrl } from './images.js'
import { exportJson, exportMarkdown, parseImport } from './exportImport.js'
import { DEFAULT_SETTINGS, KEYS, load, save } from './storage.js'

/**
 * Normalise saved settings (unknown values fall back to defaults).
 *
 * @param {object} s  settings from localStorage
 * @returns {object} complete settings object
 */
function mergeSettings(s) {
  return {
    provider: s?.provider === 'openai' ? 'openai' : 'azure',
    systemPrompt: s?.systemPrompt ?? DEFAULT_SETTINGS.systemPrompt,
    temperature: s?.temperature ?? DEFAULT_SETTINGS.temperature,
    models: { ...DEFAULT_SETTINGS.models, ...(s?.models || {}) },
    effort: ['minimal', 'low', 'medium', 'high'].includes(s?.effort) ? s.effort : '',
    tools: ['ask', 'auto'].includes(s?.tools) ? s.tools : 'off',
  }
}

/** Settings remembered per session (sent as `agent-loop.settings` / stored with each message). */
const SESSION_KEYS = ['provider', 'model', 'effort', 'temperature', 'tools', 'systemPrompt']

/**
 * The settings a session last used: its newest `agent-loop.settings` override or the settings
 * stored with its newest user message (which already include older overrides).
 *
 * @param {object[]} events
 * @returns {object|null} flat {provider, model, effort, ...} or null for a fresh session
 */
function sessionSettingsOf(events) {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]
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
 * @param {object} defaults  mergeSettings() shape
 * @param {object|null} s  flat session settings
 * @returns {object} mergeSettings() shape
 */
function overlay(defaults, s) {
  if (!s) {
    return defaults
  }
  const provider = s.provider === 'openai' || s.provider === 'azure' ? s.provider : defaults.provider
  const merged = mergeSettings({ ...defaults, ...s, provider })
  if (s.model !== undefined) {
    merged.models = { ...merged.models, [provider]: s.model }
  }
  return merged
}

/** mergeSettings() shape -> the flat per-session form. */
const flatten = (s) => ({
  provider: s.provider,
  model: s.models[s.provider] || '',
  effort: s.effort,
  temperature: s.temperature,
  tools: s.tools,
  systemPrompt: s.systemPrompt,
})

/**
 * Collapsible reasoning of an assistant turn. Open while the model is still thinking (no answer
 * text yet), collapsed afterwards. When the provider reports reasoning tokens but sends no text
 * (OpenAI/Azure reasoning models over chat completions; Claude without
 * AZURE_ANTHROPIC_THINKING_DISPLAY=summarized), says so instead of showing nothing.
 *
 * @param {{m: object, streaming: boolean}} props
 */
function Reasoning({ m, streaming }) {
  const [open, setOpen] = useState(null) // null: follow streaming; then the user's choice
  if (!m.reasoning) {
    return m.reasoningTokens ? (
      <div className="think think-hidden" title="The provider does not return reasoning text">
        Reasoned · {m.reasoningTokens} tokens (text not returned by the provider)
      </div>
    ) : null
  }
  const thinking = streaming && !m.content
  const words = m.reasoning.trim().split(/\s+/).length
  return (
    <details
      className="think"
      open={open ?? thinking}
      onToggle={(e) => {
        if (e.target.open !== (open ?? thinking)) {
          setOpen(e.target.open)
        }
      }}
    >
      <summary>
        {thinking ? 'Thinking…' : 'Reasoning'} · {words} words
        {m.reasoningTokens ? ` · ${m.reasoningTokens} tokens` : ''}
      </summary>
      <div className="plain">{m.reasoning}</div>
    </details>
  )
}

/**
 * One message in the list: user bubble, assistant bubble (reasoning, Markdown, copy/regenerate),
 * tool card, banner or plugin-rendered event.
 *
 * @param {object} props  `m` is the folded message (see events.js)
 */
const Message = memo(function Message({
  m,
  isLast,
  running,
  onRegenerate,
  chatId,
  onDecide,
  renderers,
}) {
  if (m.role === 'tool') {
    return (
      <div className="msg tool-msg">
        <ToolCard m={m} chatId={chatId} onDecide={onDecide} />
      </div>
    )
  }
  if (m.role === 'banner') {
    return <div className="banner-msg">{m.content}</div>
  }
  if (m.role === 'plugin') {
    return (
      <div className="msg tool-msg">
        <PluginEvent m={m} renderers={renderers} session={chatId} />
      </div>
    )
  }
  if (
    m.role === 'assistant' &&
    !m.content &&
    !m.reasoning &&
    !m.reasoningTokens &&
    !m.error &&
    m.toolCalls?.length
  ) {
    return null // an assistant turn that only called tools; the tool cards say it all
  }
  const streaming = running && m.draft
  return (
    <div className={`msg ${m.role}`}>
      <div className="bubble">
        {m.role === 'assistant' ? (
          <>
            <Reasoning m={m} streaming={streaming} />
            {m.content ? <Markdown>{m.content}</Markdown> : streaming && <Dots />}
            {m.error && <div className="error">⚠ {m.error}</div>}
            {!running && !m.draft && m.content && (
              <div className="actions">
                <button onClick={() => navigator.clipboard.writeText(m.content)}>Copy</button>
                {isLast && (
                  <button
                    onClick={onRegenerate}
                    title="Forks the chat just before this answer and asks again"
                  >
                    Regenerate
                  </button>
                )}
              </div>
            )}
          </>
        ) : (
          <>
            {m.images?.length > 0 && (
              <div className="msg-images">
                {m.images.map((u, i) => (
                  <img key={i} src={u} alt="" />
                ))}
              </div>
            )}
            {m.content && <Markdown breaks>{m.content}</Markdown>}
          </>
        )}
      </div>
    </div>
  )
})

/** Options of the reasoning-effort picker: [value, label]. */
const EFFORT_OPTIONS = [
  ['', 'Reasoning: default'],
  ['minimal', 'Reasoning: minimal'],
  ['low', 'Reasoning: low'],
  ['medium', 'Reasoning: medium'],
  ['high', 'Reasoning: high'],
]

/**
 * The input box with image attachments and the tools / model / effort pickers. It keeps its own
 * state so typing never re-renders the message list.
 *
 * @param {object} props
 */
function Composer({
  streaming,
  onSend,
  onStop,
  models,
  model,
  onModel,
  effort,
  onEffort,
  tools,
  onTools,
  toolsAvailable,
}) {
  const [input, setInput] = useState('')
  const [images, setImages] = useState([])
  const [drag, setDrag] = useState(false)
  const ref = useRef(null)
  const fileRef = useRef(null)

  /** Convert dropped, pasted or picked image files into data URLs (max MAX_IMAGES). */
  async function addFiles(fileList) {
    const files = [...fileList].filter((f) => f.type.startsWith('image/')) // copy before any await
    for (const f of files) {
      try {
        const url = await fileToDataUrl(f)
        setImages((a) => (a.length < MAX_IMAGES ? [...a, url] : a))
      } catch {
        alert(`Could not read image ${f.name || ''}`)
      }
    }
  }

  /** Send the typed text and attached images, then clear the box. */
  const submit = () => {
    const text = input.trim()
    if ((!text && !images.length) || streaming) {
      return
    }
    onSend(text, images)
    setInput('')
    setImages([])
    if (ref.current) {
      ref.current.style.height = 'auto'
    }
  }

  return (
    <div className="composer">
      <div
        className={`box ${drag ? 'drag' : ''}`}
        onDragOver={(e) => {
          e.preventDefault()
          setDrag(true)
        }}
        onDragLeave={() => setDrag(false)}
        onDrop={(e) => {
          e.preventDefault()
          setDrag(false)
          addFiles(e.dataTransfer.files)
        }}
      >
        {images.length > 0 && (
          <div className="thumbs">
            {images.map((u, i) => (
              <div className="thumb" key={i}>
                <img src={u} alt="" />
                <button
                  onClick={() => setImages((a) => a.filter((_, j) => j !== i))}
                  title="Remove"
                >
                  ✕
                </button>
              </div>
            ))}
          </div>
        )}
        <textarea
          ref={ref}
          rows={1}
          value={input}
          placeholder="Message…  (Enter to send, Shift+Enter for newline; paste or drop images)"
          onChange={(e) => {
            setInput(e.target.value)
            e.target.style.height = 'auto'
            e.target.style.height = Math.min(e.target.scrollHeight, 200) + 'px'
          }}
          onPaste={(e) => {
            const files = [...e.clipboardData.files].filter((f) => f.type.startsWith('image/'))
            if (files.length) {
              e.preventDefault()
              addFiles(files)
            }
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              submit()
            }
          }}
        />
        <div className="bar">
          <button
            className="ghost"
            title={`Attach images (max ${MAX_IMAGES})`}
            onClick={() => fileRef.current?.click()}
          >
            📎
          </button>
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            multiple
            hidden
            onChange={(e) => {
              addFiles(e.target.files)
              e.target.value = ''
            }}
          />
          <span className="spacer" />
          <select
            className="pick"
            title={
              toolsAvailable
                ? 'Code execution in a Podman sandbox'
                : 'No tool plugins are available'
            }
            value={tools}
            onChange={(e) => onTools(e.target.value)}
            disabled={!toolsAvailable}
          >
            <option value="off">Tools: off</option>
            <option value="ask">Tools: ask first</option>
            <option value="auto">Tools: auto-run</option>
          </select>
          <select
            className="pick"
            title="Model"
            value={model}
            onChange={(e) => onModel(e.target.value)}
            disabled={!models.length}
          >
            {models.length ? (
              models.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))
            ) : (
              <option>no model</option>
            )}
          </select>
          <select
            className="pick"
            title="Reasoning effort (needs a reasoning model)"
            value={effort}
            onChange={(e) => onEffort(e.target.value)}
          >
            {EFFORT_OPTIONS.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
          {streaming ? (
            <button className="primary" onClick={onStop}>
              Stop
            </button>
          ) : (
            <button className="primary" onClick={submit} disabled={!input.trim() && !images.length}>
              Send
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

/** Environment variables each provider needs (shown in the settings dialog). */
const ENV_HINT = {
  azure: 'AZURE_API_ENDPOINT, AZURE_API_KEY, AZURE_API_VERSION, AZURE_API_MODEL',
  openai: 'OPENAI_API_ENDPOINT, OPENAI_API_KEY, OPENAI_API_MODEL',
}

/**
 * Chat settings, kept in this browser: provider, system prompt, temperature, LLM status.
 *
 * @param {object} props
 */
function ChatSettings({ settings, onChange, config, configError }) {
  const p = settings.provider
  const c = config?.[p]
  return (
    <div className="modal-body">
      <div>
        <label>Provider</label>
        <select value={p} onChange={(e) => onChange({ ...settings, provider: e.target.value })}>
          <option value="azure">Azure OpenAI</option>
          <option value="openai">OpenAI-compatible</option>
        </select>

        <div className={`status ${c?.ok ? 'ok' : 'bad'}`}>
          {configError ? (
            configError
          ) : !c ? (
            'Checking…'
          ) : c.ok ? (
            <>
              Configured via env · endpoint <code>{c.endpoint}</code> · model <code>{c.model}</code>
            </>
          ) : (
            <>
              Missing environment variables: <code>{c.missing.join(', ')}</code>
            </>
          )}
        </div>

        <label>System prompt</label>
        <textarea
          rows={3}
          value={settings.systemPrompt}
          onChange={(e) => onChange({ ...settings, systemPrompt: e.target.value })}
        />

        <label>Temperature (leave empty to omit)</label>
        <input
          value={settings.temperature}
          onChange={(e) => onChange({ ...settings, temperature: e.target.value })}
          placeholder="e.g. 0.7"
        />

        <p className="hint">
          Endpoint, key and model are read by the server from the environment it was started in (
          {ENV_HINT[p]}). Optional: {p === 'azure' ? 'AZURE_API_MODELS' : 'OPENAI_API_MODELS'}{' '}
          (comma-separated) adds more choices to the model picker below the chat box. Azure
          deployments named claude* automatically use Anthropic's Messages API
          (services.ai.azure.com/anthropic). Edit them in the Environment tab, then restart. Chats
          are stored on the server as append-only event logs (harness-data/sessions).
        </p>
        <p className="hint">These chat settings are kept in this browser.</p>
      </div>
    </div>
  )
}

/**
 * Replace image URLs in messages by data URLs, so exported chats are self-contained.
 *
 * @param {object[]} messages
 * @returns {Promise<object[]>}
 */
const inlineImages = async (messages) =>
  Promise.all(
    messages.map(async (m) => {
      if (!m.images?.length) {
        return m
      }
      const images = await Promise.all(
        m.images.map(async (u) => {
          if (u.startsWith('data:')) {
            return u
          }
          const b = await (await fetch(u)).blob()
          return new Promise((res) => {
            const r = new FileReader()
            r.onload = () => res(r.result)
            r.readAsDataURL(b)
          })
        }),
      )
      return { ...m, images }
    }),
  )

/**
 * The root component.
 *
 * @returns {JSX.Element}
 */
export default function App() {
  const [hello, setHello] = useState(null)
  const [helloError, setHelloError] = useState('')
  const [sessions, setSessions] = useState([])
  const [sessionsLoaded, setSessionsLoaded] = useState(false)
  const autoPicked = useRef(false)
  const created = useRef(new Set()) // ids created here that the list may not show yet
  const [activeId, setActiveId] = useState(() => load(KEYS.active, null))
  // browser defaults = what the last change was; new chats start from them
  const [defaults, setDefaults] = useState(() => mergeSettings(load(KEYS.settings, {})))
  const [pending, setPending] = useState({}) // session -> settings posted but not yet echoed
  const fileRef = useRef(null)
  const [showSettings, setShowSettings] = useState(false)
  const [sidebar, setSidebar] = useState(false)
  const [config, setConfig] = useState(null)
  const [configError, setConfigError] = useState('')
  const [sandbox, setSandbox] = useState(null)
  const [renderers, setRenderers] = useState({})
  const [oldChats, setOldChats] = useState(() =>
    load(KEYS.convs, []).filter((c) => c.messages?.length),
  )
  const [notice, setNotice] = useState('')
  const scrollRef = useRef(null)
  const stickRef = useRef(true)

  const toolsAvailable = !!hello?.tools?.length
  const agentAvailable = !!hello?.plugins?.some(
    (p) => p.id === 'agent-loop' && p.status === 'loaded',
  )

  const refreshSessions = useCallback(
    () =>
      api
        .listSessions()
        .then((list) => {
          setSessions(list)
          setSessionsLoaded(true)
        })
        .catch(() => {}),
    [],
  )

  // ---- boot: kernel hello, provider config, UI contributions from other plugins
  useEffect(() => {
    api
      .hello()
      .then(setHello)
      .catch((e) => setHelloError(e.message))
    api
      .llmConfig()
      .then(setConfig)
      .catch((e) => setConfigError(e.message))
    refreshSessions()
    api
      .contributions('ui.renderer')
      .then(async (list) => {
        const mods = {}
        for (const r of list) {
          try {
            mods[r.data.kind] = await import(
              /* @vite-ignore */ `/api/assets/${r.plugin}/${r.data.module}`
            )
          } catch (e) {
            console.warn('renderer failed to load', r, e)
          }
        }
        setRenderers(mods)
      })
      .catch(() => {})
    const es = new EventSource(api.globalStreamUrl)
    let t
    es.addEventListener('session', () => {
      clearTimeout(t)
      t = setTimeout(refreshSessions, 300)
    })
    return () => {
      es.close()
      clearTimeout(t)
    }
  }, [refreshSessions])

  useEffect(() => {
    if (!toolsAvailable || defaults.tools === 'off') {
      return
    }
    api
      .sandboxHealth()
      .then(setSandbox)
      .catch((e) => setSandbox({ ok: false, problems: [e.message] }))
  }, [toolsAvailable, defaults.tools])

  // Once the list is loaded: drop a remembered id the kernel no longer has (e.g. harness-data was
  // cleared), and open the newest chat on first load only, so "New chat" (activeId null) sticks.
  useEffect(() => {
    if (!sessionsLoaded) {
      return
    }
    if (activeId && (created.current.has(activeId) || sessions.some((s) => s.id === activeId))) {
      autoPicked.current = true
      return
    }
    if (activeId) {
      setActiveId(sessions[0]?.id ?? null)
    } else if (!autoPicked.current && sessions.length) {
      setActiveId(sessions[0].id)
    }
    autoPicked.current = true
  }, [sessions, sessionsLoaded, activeId])
  useEffect(() => {
    save(KEYS.settings, defaults)
  }, [defaults])
  useEffect(() => {
    save(KEYS.active, activeId)
  }, [activeId])

  // follow only ids the kernel knows: a stale remembered id would 404 before the effect above drops it
  const known =
    sessionsLoaded && (created.current.has(activeId) || sessions.some((s) => s.id === activeId))
  const {
    events,
    live,
    running,
    error: sessionError,
    setRunning,
  } = useSession(known ? activeId : null)
  const messages = useMemo(
    () => fold(events, live, new Set(Object.keys(renderers))),
    [events, live, renderers],
  )
  const stats = useMemo(() => usageStats(events), [events])

  // per-session settings: the session's own (log, or a just-posted change) over browser defaults
  const stored = useMemo(() => sessionSettingsOf(events), [events])
  useEffect(() => {
    // the log caught up (our echo, or a change from another tab): stop overriding it locally
    setPending((p) => (activeId in p ? (({ [activeId]: _, ...rest }) => rest)(p) : p))
  }, [stored]) // eslint-disable-line react-hooks/exhaustive-deps
  const settings = overlay(defaults, (activeId && pending[activeId]) || stored)
  const settingsRef = useRef(settings)
  settingsRef.current = settings
  const c = config?.[settings.provider]
  const models = c?.models || []
  const model = models.includes(settings.models[settings.provider])
    ? settings.models[settings.provider]
    : models[0] || ''

  /**
   * Change settings for the active session (persisted as an `agent-loop.settings` event) and make
   * them the defaults for new chats.
   *
   * @param {object | ((s: object) => object)} next  full settings or an updater
   */
  const setSettings = (next) => {
    const value = typeof next === 'function' ? next(settingsRef.current) : next
    settingsRef.current = value
    setDefaults(value)
    if (activeId) {
      const flat = flatten(value)
      setPending((p) => ({ ...p, [activeId]: flat }))
      api.postEvent(activeId, 'agent-loop.settings', flat).catch((e) => setNotice(e.message))
    }
  }
  const last = messages[messages.length - 1]
  // between sending and the first token (and between tool rounds) nothing else is on screen
  const waiting =
    running &&
    !messages.some((m) => m.draft) &&
    !(last?.role === 'tool' && last.status === 'running')

  useEffect(() => {
    const el = scrollRef.current
    if (el && stickRef.current) {
      el.scrollTop = el.scrollHeight
    }
  }, [messages])

  const active = sessions.find((s) => s.id === activeId)
  /** The settings sent with a message (provider, model, effort, temperature, tools, system prompt). */
  const currentSettings = () => {
    const s = settingsRef.current
    return {
      provider: s.provider,
      model,
      effort: s.effort,
      temperature: s.temperature,
      tools: s.tools,
      systemPrompt: s.systemPrompt,
    }
  }

  /** The active session id, creating a new session when none is selected. */
  async function ensureSession() {
    if (activeId) {
      return activeId
    }
    const id = await api.createSession('New chat')
    created.current.add(id)
    setActiveId(id) // before sending, so the session's stream is followed from the start
    await refreshSessions()
    return id
  }

  /** Send a user message and start the agent. */
  async function send(text, images = []) {
    if ((!text && !images.length) || running) {
      return
    }
    stickRef.current = true
    try {
      const id = await ensureSession()
      setRunning(true)
      await api.sendMessage(id, { text, images, settings: currentSettings() })
      refreshSessions()
    } catch (e) {
      setRunning(false)
      setNotice(e.message)
    }
  }

  /** Fork the chat just before the last answer and ask again. */
  async function regenerate() {
    if (running || !activeId) {
      return
    }
    const lastUser = [...events].reverse().find((e) => e.kind === 'user')
    if (!lastUser) {
      return
    }
    try {
      const id = await api.forkSession(activeId, lastUser.seq, active?.title)
      await refreshSessions()
      setActiveId(id)
      await api.wake(id, currentSettings())
    } catch (e) {
      setNotice(e.message)
    }
  }
  const regenRef = useRef()
  regenRef.current = regenerate
  const onRegenerate = useCallback(() => regenRef.current(), [])
  const onStop = useCallback(() => {
    if (activeId) {
      api.stop(activeId)
    }
  }, [activeId])

  const onDecide = useCallback(
    (callId, decision) => {
      api
        .decide(activeId, callId, { granted: decision !== 'deny', remember: decision === 'always' })
        .catch((e) => setNotice(e.message))
    },
    [activeId],
  )

  /** Start a new chat: create the session now so it shows in the sidebar and can be configured. */
  async function addChat() {
    // allowed while another chat runs: runs are server-side and keep going in their own session
    setSidebar(false)
    try {
      const id = await api.createSession('New chat')
      created.current.add(id)
      setActiveId(id)
      await refreshSessions()
    } catch (e) {
      setNotice(e.message)
    }
  }

  /** Delete a session (not while it is running). */
  async function deleteChat(id) {
    if (running && id === activeId) {
      return
    }
    try {
      await api.deleteSession(id)
    } catch (e) {
      return setNotice(e.message)
    }
    await refreshSessions()
    if (id === activeId) {
      setActiveId(sessions.find((s) => s.id !== id)?.id ?? null)
    }
  }

  /** Ask for a new title and rename the session. */
  async function renameChat(s) {
    const t = prompt('Rename chat', s.title)
    if (t?.trim()) {
      await api.renameSession(s.id, t.trim())
      refreshSessions()
    }
  }

  /** Import chats from a JSON file chosen by the user. */
  async function onImport(e) {
    const f = e.target.files?.[0]
    e.target.value = ''
    if (!f) {
      return
    }
    try {
      const imported = parseImport(await f.text(), new Set())
      const { ids } = await api.importChats(imported)
      await refreshSessions()
      if (ids[0]) {
        setActiveId(ids[0])
      }
    } catch (err) {
      alert('Import failed: ' + err.message)
    }
  }

  /** Import the old localStorage chats into server sessions, then forget them locally. */
  async function importOld() {
    try {
      const { ids } = await api.importChats(oldChats)
      localStorage.removeItem(KEYS.convs)
      setOldChats([])
      await refreshSessions()
      if (ids[0]) {
        setActiveId(ids[0])
      }
    } catch (err) {
      setNotice('Import failed: ' + err.message)
    }
  }

  /** Export the active chat as JSON ("json") or Markdown ("md"). */
  async function exportActive(kind) {
    if (!active) {
      return
    }
    const conv = {
      id: active.id,
      title: active.title,
      messages: await inlineImages(
        messages.filter((m) => !m.draft && ['user', 'assistant', 'tool'].includes(m.role)),
      ),
      updated: Date.now(),
    }
    if (kind === 'md') {
      exportMarkdown(conv)
    } else {
      exportJson([conv], `${active.title.slice(0, 30)}.json`)
    }
  }

  const envError =
    configError ||
    (c && !c.ok
      ? `Missing environment variables for ${settings.provider === 'azure' ? 'Azure OpenAI' : 'OpenAI-compatible'}: ${c.missing.join(', ')}. Set them in the shell that starts the server and restart it.`
      : '')

  return (
    <div className="app">
      <aside className={sidebar ? 'open' : ''}>
        <button className="primary wide" onClick={addChat}>
          + New chat
        </button>
        <div className="list">
          {sessions.map((s) => (
            <div
              key={s.id}
              className={`item ${s.id === activeId ? 'active' : ''}`}
              onClick={() => {
                if (!running) {
                  setActiveId(s.id)
                  setSidebar(false)
                }
              }}
            >
              <span
                className="title"
                onDoubleClick={() => renameChat(s)}
                title="Double-click to rename"
              >
                {s.fork ? '⑂ ' : ''}
                {s.title}
              </span>
              <button
                className="ghost"
                onClick={(e) => {
                  e.stopPropagation()
                  deleteChat(s.id)
                }}
                title="Delete"
              >
                ✕
              </button>
            </div>
          ))}
        </div>
        <div className="foot">
          <button className="ghost" onClick={() => setShowSettings(true)}>
            ⚙ Settings
          </button>
          <button
            className="ghost"
            onClick={() => fileRef.current?.click()}
            title="Import chats from a JSON export"
          >
            ⬆ Import
          </button>
          <input
            ref={fileRef}
            type="file"
            accept="application/json,.json"
            hidden
            onChange={onImport}
          />
        </div>
      </aside>

      <main>
        <header>
          <button className="ghost menu" onClick={() => setSidebar((s) => !s)}>
            ☰
          </button>
          <span className="model">
            {settings.provider === 'azure' ? 'Azure' : 'OpenAI-compatible'} · {model || 'no model'}
          </span>
          <span className="spacer" />
          {active && messages.length > 0 && (
            <>
              <a
                className="ghost-link"
                href={`/api/sessions/${active.id}/log`}
                title="Download the raw append-only event log (JSONL)"
              >
                log
              </a>
              <button
                className="ghost"
                onClick={() => exportActive('json')}
                title="Export this chat as JSON"
              >
                JSON
              </button>
              <button
                className="ghost"
                onClick={() => exportActive('md')}
                title="Export this chat as Markdown"
              >
                MD
              </button>
            </>
          )}
        </header>

        {(helloError || sessionError) && (
          <div className="banner">⚠ {helloError || sessionError}</div>
        )}
        {hello && !agentAvailable && (
          <div className="banner">
            ⚠ The agent-loop plugin is not loaded, so chats cannot be answered. Plugin status:{' '}
            {hello.plugins
              .map((p) => `${p.id}=${p.status}${p.error ? ` (${p.error})` : ''}`)
              .join(', ')}
          </div>
        )}
        {envError && <div className="banner">⚠ {envError}</div>}
        {settings.tools !== 'off' && sandbox && (!sandbox.ok || sandbox.warnings?.length > 0) && (
          <div className="banner">
            ⚠ Code sandbox: {[...(sandbox.problems || []), ...(sandbox.warnings || [])].join(' ')}
          </div>
        )}
        {settings.tools !== 'off' && hello && !toolsAvailable && (
          <div className="banner">⚠ No tool plugins are loaded.</div>
        )}
        {oldChats.length > 0 && (
          <div className="banner info">
            {oldChats.length} chat{oldChats.length > 1 ? 's' : ''} from this browser's old local
            storage can be moved to the server. <button onClick={importOld}>Import them</button>{' '}
            <button className="ghost" onClick={() => setOldChats([])}>
              Dismiss
            </button>
          </div>
        )}
        {notice && (
          <div className="banner" onClick={() => setNotice('')}>
            ⚠ {notice} (click to dismiss)
          </div>
        )}

        <div
          className="messages"
          ref={scrollRef}
          onScroll={(e) => {
            const el = e.currentTarget
            stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
          }}
        >
          {messages.length
            ? messages.map((m, i) => (
                <Message
                  key={m.id}
                  m={m}
                  isLast={
                    i === messages.length - 1 ||
                    (i === messages.length - 2 && messages[i + 1]?.role === 'banner')
                  }
                  running={running}
                  onRegenerate={onRegenerate}
                  chatId={activeId}
                  onDecide={onDecide}
                  renderers={renderers}
                />
              ))
            : null}
          {waiting && (
            <div className="msg assistant">
              <div className="bubble">
                <Dots />
              </div>
            </div>
          )}
          {!messages.length && !waiting && (
            <div className="empty">
              <h1>How can I help?</h1>
            </div>
          )}
        </div>

        <StatsLine stats={stats} />
        <Composer
          streaming={running}
          onSend={send}
          onStop={onStop}
          models={models}
          model={model}
          onModel={(m) => setSettings((s) => ({ ...s, models: { ...s.models, [s.provider]: m } }))}
          effort={settings.effort}
          onEffort={(e) => setSettings((s) => ({ ...s, effort: e }))}
          tools={settings.tools}
          onTools={(t) => setSettings((s) => ({ ...s, tools: t }))}
          toolsAvailable={toolsAvailable}
        />
      </main>

      {showSettings && (
        <ConfigEditor
          onClose={() => setShowSettings(false)}
          chat={
            <ChatSettings
              settings={settings}
              onChange={setSettings}
              config={config}
              configError={configError}
            />
          }
        />
      )}
    </div>
  )
}
