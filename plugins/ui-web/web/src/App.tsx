/**
 * The chat application: session list, message list, composer, settings and the plumbing between
 * them and the kernel API. All chat state lives on the server (the session log); this component
 * only caches what it shows.
 *
 * Example:
 *   createRoot(document.getElementById('root')).render(<App />)   // see main.tsx
 */
import {
  Fragment,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { ChangeEvent, UIEvent } from 'react'
import Markdown from './Markdown.tsx'
import * as api from './api.ts'
import ConfigEditor from './config/ConfigEditor.tsx'
import Requests from './Requests.tsx'
import Toasts from './Toasts.tsx'
import { setToastAlways, toastAlways } from './toasts.ts'
import { fold, usageStats, msgTime } from './events.ts'
import { useSession } from './session.ts'
import type {
  ContextBreakdown,
  Hello,
  LlmConfig,
  QueuedMessage,
  SandboxHealth,
  SearchResult,
  SessionPlugin,
  SessionSummary,
} from './api.ts'
import type {
  AppUi,
  AssistantMsg,
  Extensions,
  ExtValue,
  FlatSettings,
  ImageRef,
  Msg,
  PanelEntry,
  Provider,
  RetryInfo,
  Settings,
  ToolbarEntry,
  ToolsMode,
  UiApi,
  UsageStats,
  UserMsg,
} from './types.ts'
import type { Suggestion } from './commands.ts'
import type { OnDecide } from './tools/ToolCard.tsx'

/* eslint-disable @typescript-eslint/no-explicit-any -- settings and panel state come from
   localStorage and the log (checked by mergeSettings / overlay) */

/** The side pane of one chat: the tab on screen, the props each panel last opened with, and the
 * state each saved (api.savePanelState). */
interface PaneState {
  active?: string | null | undefined
  props: Record<string, Record<string, unknown>>
  saved: Record<string, Record<string, unknown>>
}

/** Provenance a plugin attaches to a message (a PDF selection, an upload). */
interface MetaItem {
  kind?: string | undefined
  cite?: string | undefined
  title?: string | undefined
  [k: string]: unknown
}

/** What is handed to the composer: text, images, provenance (`append`: after what is typed). */
interface Prefill {
  text?: string
  images?: string[]
  meta?: MetaItem[]
  append?: boolean
}

/** A file being uploaded into the sandbox, as its chip shows it. */
interface Upload {
  key: string
  name: string
  size: number
  status: 'uploading' | 'done' | 'error'
  path?: string
  workdir?: string
  error?: string
}

/** What a slash command showed (ui.show). */
interface CmdOutput {
  title: string
  md: string
}

/** The composer's send path (App's send). */
type SendFn = (
  text: string,
  images?: ImageRef[],
  meta?: MetaItem[],
  opts?: { interrupt?: boolean },
) => Promise<void>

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
const fmtTok = (n: number) =>
  n >= 1e6
    ? `${(n / 1e6).toFixed(2)}M`
    : n >= 1e4
      ? `${Math.round(n / 1e3)}k`
      : n >= 1e3
        ? `${(n / 1e3).toFixed(1)}k`
        : `${n}`

/** "2.3 MB" */
const fmtBytes = (n: number) =>
  n >= 1048576
    ? `${(n / 1048576).toFixed(1)} MB`
    : n >= 1024
      ? `${Math.round(n / 1024)} kB`
      : `${n} B`

/** True on phone-sized screens, where panes overlay the chat instead of sitting beside it. */
const isNarrow = () =>
  typeof window !== 'undefined' && window.matchMedia?.('(max-width: 720px)').matches

/** No UI contributions loaded (yet). */
const EMPTY_EXT: Extensions = emptyExtensions()

/** Seconds with one decimal. */
const fmtSec = (ms: number) => `${(ms / 1000).toFixed(1)}s`

/** USD with precision that suits the amount: $0.0042, $0.37, $12.40. */
const fmtUsd = (x: number) => `$${x < 0.01 ? x.toFixed(4) : x < 1 ? x.toFixed(3) : x.toFixed(2)}`

/**
 * One muted line above the input: last reply's tokens and timings, session totals, context use.
 */
function StatsLine({ stats }: { stats: UsageStats }) {
  const l = stats.last
  if (!l) {
    return null
  }
  const cache = [
    l.cached ? `${fmtTok(l.cached)} cached` : '',
    l.cacheWrite ? `${fmtTok(l.cacheWrite)} written to cache` : '',
  ].filter(Boolean)
  const parts = [
    `last ${fmtTok(l.in)} in${cache.length ? ` (${cache.join(', ')})` : ''} / ${fmtTok(l.out)} out`,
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
    const hit = stats.totalIn ? Math.round((100 * stats.totalCached) / stats.totalIn) : 0
    parts.push(
      `session ${fmtTok(stats.totalIn)} in${hit ? ` (${hit}% from cache)` : ''} / ${fmtTok(stats.totalOut)} out`,
    )
  }
  parts.push(
    l.window
      ? `context ${fmtTok(l.ctx)} / ${fmtTok(l.window)} (${Math.round((100 * l.ctx) / l.window)}%)`
      : `context ${fmtTok(l.ctx)}`,
  )
  if (stats.cost || stats.unpriced) {
    // "+" marks a lower bound: some calls used a model with no entry in pricing.ts
    parts.unshift(`cost ${fmtUsd(stats.cost)}${stats.unpriced ? '+' : ''}`)
  }
  return <span>{parts.join(' · ')}</span>
}

/**
 * The stats line plus the context controls: a rough breakdown of what the model sees (system
 * prompt, tool definitions, history; agent-loop's GET …/context) and a Compact button that
 * summarizes the older part now (POST …/compact).
 */
function StatsBar({
  stats,
  session,
  running,
  onNotice,
}: {
  stats: UsageStats
  session: string | null
  running: boolean
  onNotice: (text: string) => void
}) {
  const [parts, setParts] = useState<ContextBreakdown | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => setParts(null), [session])
  if (!session) {
    return null
  }
  /** Fetch the breakdown (toggle). */
  const toggle = async () => {
    if (parts) {
      setParts(null)
      return
    }
    if (!session) {
      return
    }
    try {
      setParts(await api.contextBreakdown(session))
    } catch (e) {
      onNotice((e as Error).message)
    }
  }
  /** Summarize the older messages now. */
  const compact = async () => {
    if (!session) {
      return
    }
    setBusy(true)
    try {
      const r = await api.compact(session)
      onNotice(
        r.upto !== undefined
          ? `Compacted up to #${r.upto}: context ≈ ${Math.round(r.before / 1000)}k → ` +
              `${Math.round(r.after / 1000)}k tokens (estimate; the stats line updates after the ` +
              `next reply)`
          : `Not compacted: ${r.skipped}`,
      )
      if (parts) {
        setParts(await api.contextBreakdown(session))
      }
    } catch (e) {
      onNotice((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="stats">
      <StatsLine stats={stats} />
      <button className="link" onClick={toggle} title="What the model sees, by part (estimate)">
        {parts
          ? `≈ system ${fmtTok(parts.system)} · tools ${fmtTok(parts.tools)} (${parts.toolCount ?? '?'}) · history ${fmtTok(parts.history)} (${parts.messages} messages${parts.hidden ? `, ${parts.hidden} results hidden` : ''})`
          : 'context…'}
      </button>
      <button
        className="link"
        onClick={compact}
        disabled={busy || running}
        title="Summarize the older part of this chat now (the model then sees the summary)"
      >
        {busy ? 'compacting…' : 'compact'}
      </button>
    </div>
  )
}
import ToolCard from './tools/ToolCard.tsx'
import PluginEvent from './PluginEvent.tsx'
import SummaryCard from './SummaryCard.tsx'
import Mount from './Mount.tsx'
import Icon from './Icon.tsx'
import { emptyExtensions, ExtContext, loadExtensions, makeApi } from './extensions.ts'
import { MAX_IMAGES, fileToDataUrl } from './images.ts'
import { exportJson, exportMarkdown, parseImport } from './exportImport.ts'
import type { ExportMessage } from './exportImport.ts'
import { KEYS, load, save } from './storage.ts'
import {
  applyArg,
  buildRegistry,
  complete,
  resolve,
  run as runCommand,
  unescape,
} from './commands.ts'
import { BUILTINS } from './builtins.ts'
import {
  EFFORT_OPTIONS,
  flatten,
  mergeSettings,
  overlay,
  providerChoices,
  providerLabel,
  sessionSettingsOf,
  usableProvider,
} from './settings.ts'

/** localStorage key: whether the sidebar's Feeds group is open. */
const FEEDS_OPEN_KEY = 'harness.feeds.open'

/**
 * Collapsible reasoning of an assistant turn. Open while the model is still thinking (no answer
 * text yet), collapsed afterwards. When the provider reports reasoning tokens but sends no text
 * (OpenAI/Azure reasoning models over chat completions; Claude without
 * AZURE_ANTHROPIC_THINKING_DISPLAY=summarized), says so instead of showing nothing.
 */
function Reasoning({ m, streaming }: { m: AssistantMsg; streaming: boolean }) {
  const [open, setOpen] = useState<boolean | null>(null) // null: follow streaming; then the user's choice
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
        if (e.currentTarget.open !== (open ?? thinking)) {
          setOpen(e.currentTarget.open)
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

/** Archived chats in the sidebar (collapsed by default): restore one, or delete it for good.
 *
 *   version: bumped after archiving, to refetch
 */
function ArchivedChats({
  version,
  onRestored,
  onNotice,
}: {
  version: number
  onRestored: (id: string) => void
  onNotice: (text: string) => void
}) {
  const [list, setList] = useState<SessionSummary[]>([])
  const [open, setOpen] = useState(false)
  const [tick, setTick] = useState(0)
  useEffect(() => {
    let gone = false
    api
      .archivedSessions()
      .then((r) => !gone && setList(r.sessions || []))
      .catch(() => !gone && setList([]))
    return () => {
      gone = true
    }
  }, [version, tick, open])
  if (!list.length) {
    return null
  }

  /** Run an action, then refetch. */
  const act = async (fn: () => Promise<unknown>, after?: () => void) => {
    try {
      await fn()
      setTick((t) => t + 1)
      after?.()
    } catch (e) {
      onNotice((e as Error).message)
    }
  }
  return (
    <div className="session-plugins archived">
      <button className="ghost head" onClick={() => setOpen(!open)} title="Archived chats">
        {open ? '▾' : '▸'} Archived Chats <span className="muted">({list.length})</span>
      </button>
      {open && (
        <div className="rows">
          {list.map((s) => (
            <div
              key={s.id}
              className="archived-item"
              title={new Date(s.updated * 1000).toLocaleString()}
            >
              <span className="name">
                {s.fork ? '⑂ ' : ''}
                {s.title}
              </span>
              <button
                className="ghost"
                title="Restore"
                onClick={() =>
                  act(
                    () => api.restoreSession(s.id),
                    () => onRestored(s.id),
                  )
                }
              >
                ↺
              </button>
              <button
                className="ghost"
                title="Delete for good (log and workspace)"
                onClick={() =>
                  window.confirm(`Delete "${s.title}" for good?`) &&
                  act(() => api.deleteArchived(s.id))
                }
              >
                ✕
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

/**
 * "Rate limited (HTTP 429) — retrying in 12 s (2/6)" under the waiting dots, counting down.
 */
function RetryNote({ r }: { r: RetryInfo }) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(t)
  }, [r])
  const left = Math.max(0, Math.ceil((r.until - now) / 1000))
  let why = `Network error (${r.code || 'connection'})`
  if (r.status === 429) {
    why = 'Rate limited (HTTP 429)'
  } else if (r.status) {
    why = `HTTP ${r.status} from the model endpoint`
  }
  return (
    <div
      className="muted retry-note"
      title={r.hinted ? 'Wait time asked by the server' : 'Backoff with jitter'}
    >
      {why} — {left > 0 ? `retrying in ${left} s` : 'retrying…'} ({r.retry}/{r.of})
    </div>
  )
}

/**
 * The chat's mode in the header: a chip with a menu (Auto, or pin one of the modes), and a button
 * that opens the Agent view (everything the model is offered now). Hidden when modes are off.
 * Everything from the server is drawn as plain text (reasons and descriptions can hold model or
 * plugin text).
 *
 * @param props  version: seq of the newest `agent-loop.mode` / `agent-loop.plugins` event and the
 *   run state folded together (refetch when it changes)
 */
function ModeChip({
  session,
  version,
  onNotice,
}: {
  session: string
  version: string
  onNotice: (text: string) => void
}) {
  const [view, setView] = useState<api.SessionView | null>(null)
  const [show, setShow] = useState(false)
  useEffect(() => {
    let gone = false
    api
      .sessionView(session)
      .then((v) => !gone && setView(v))
      .catch(() => !gone && setView(null))
    return () => {
      gone = true
    }
  }, [session, version])
  if (!view?.mode) {
    // modes off: plugins suggest some, but agent-loop's `modes.default` names none, so say so
    return view?.modes.length ? (
      <span
        className="chip mode-chip"
        title={`Modes are off. Plugins suggest ${view.modes.length} (${view.modes
          .map((m) => m.id)
          .join(', ')}); in Config, agent-loop → Modes, set {"default": "search"} to turn them on.`}
      >
        modes: off
      </span>
    ) : null
  }
  const mode = view.mode
  return (
    <>
      <span
        className="chip mode-chip"
        title={`${mode.when}${mode.reason ? ' · ' + mode.reason : ''}`}
      >
        {mode.id} · {mode.pinned ? 'you' : 'auto'}
        <select
          aria-label="Mode"
          value={mode.pinned ? mode.id : ''}
          onChange={(e) =>
            api.setMode(session, e.target.value || null).catch((err) => onNotice(String(err)))
          }
        >
          <option value="">Auto (router and agent choose)</option>
          {view.modes.map((m) => (
            <option key={m.id} value={m.id}>
              {m.id}: {m.when}
            </option>
          ))}
        </select>
      </span>
      <button className="ghost" title="What the model is offered now" onClick={() => setShow(true)}>
        view
      </button>
      {show && <AgentView view={view} onClose={() => setShow(false)} />}
    </>
  )
}

/**
 * The Agent view dialog: mode, system prompt, context blocks (offered or hidden) and tools, as
 * text in <pre> (never Markdown or HTML).
 */
function AgentView({ view, onClose }: { view: api.SessionView; onClose: () => void }) {
  const m = view.mode
  const lines = [
    m
      ? `Mode: ${m.id} (${m.pinned ? 'chosen by you' : `auto, set by ${m.by}`}) from ${m.source}`
      : '',
    m ? `When: ${m.when}` : '',
    m?.playbook ? `Playbook: ${m.playbook}` : '',
    m?.tiers ? `Offers only ${m.tiers.join(', ')} tools` : '',
    m?.callBudget ? `Tool budget: ${m.callBudget} calls per message` : '',
    m?.reason ? `Reason: ${m.reason}` : '',
    '',
    'Context blocks:',
    ...view.blocks.map(
      (b) =>
        `  ${b.offered ? '+' : '-'} ${b.plugin}/${b.id}` +
        `${b.toolset ? ' [toolset ' + b.toolset + ']' : ''}` +
        `${b.playbook ? ' [playbook ' + b.playbook + ']' : ''} (${b.chars} chars)`,
    ),
    '',
    'Tools:',
    ...view.tools.map(
      (t) =>
        `  ${t.offered ? (t.sent ? '+' : '~') : '-'} ${t.name}  [${t.group}]` +
        `${t.offered && !t.loaded ? ' (not loaded yet)' : ''}`,
    ),
    '',
    '+ sent to the model   ~ offered, definition loaded on request   - hidden',
    '',
    'System prompt as last sent:',
    view.system,
  ]
  return (
    <div className="overlay" onClick={onClose}>
      <div className="modal wide" role="dialog" onClick={(e) => e.stopPropagation()}>
        <h2>Agent view</h2>
        <pre className="agent-view">{lines.join('\n')}</pre>
        <div className="row">
          <span className="spacer" />
          <button onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  )
}

/**
 * Per-session plugin switches in the sidebar: one checkbox per plugin that adds tools or system
 * prompt blocks. Unchecked plugins are left out of the model's context from the next model call
 * (stored as an `agent-loop.plugins` event, so it is per session and survives reloads).
 *
 * @param props  version: seq of the session's newest `agent-loop.plugins` event
 *   (refetch when it changes); onChange(disabledIds) right after a switch, before the server echo
 */
function SessionPlugins({
  session,
  version,
  running,
  onNotice,
  onChange,
}: {
  session: string | null
  version: number
  running: boolean
  onNotice: (text: string) => void
  onChange?: (disabled: string[]) => void
}) {
  const [list, setList] = useState<SessionPlugin[] | null>(null)
  const [open, setOpen] = useState(() => load(KEYS.pluginsOpen, false))
  useEffect(() => {
    setList(null)
    if (!session) {
      return
    }
    let gone = false
    api
      .sessionPlugins(session)
      .then((r) => !gone && setList(r.plugins))
      .catch(() => !gone && setList([]))
    return () => {
      gone = true
    }
  }, [session, version])
  if (!session || !list?.length) {
    return null
  }
  const off = list.filter((p) => !p.enabled).map((p) => p.id)
  /** `<plugin>.<toolset>` of every toolset that is switched off. */
  const offSets = list.flatMap((p) =>
    (p.toolsets || []).filter((t) => !t.enabled).map((t) => `${p.id}.${t.id}`),
  )

  /** Flip one plugin and post the new disabled lists. */
  const toggle = (id: string) => {
    const next = off.includes(id) ? off.filter((x) => x !== id) : [...off, id]
    setList((l) => l && l.map((p) => (p.id === id ? { ...p, enabled: !next.includes(id) } : p)))
    onChange?.(next)
    api.setSessionPlugins(session, next, offSets).catch((e: Error) => onNotice(e.message))
  }

  /** Flip one toolset of a plugin and post the new disabled lists. */
  const toggleSet = (plugin: string, set: string) => {
    const key = `${plugin}.${set}`
    const next = offSets.includes(key) ? offSets.filter((x) => x !== key) : [...offSets, key]
    setList(
      (l) =>
        l &&
        l.map((p) =>
          p.id === plugin
            ? {
                ...p,
                toolsets: (p.toolsets || []).map((t) =>
                  t.id === set ? { ...t, enabled: !next.includes(key) } : t,
                ),
              }
            : p,
        ),
    )
    api.setSessionPlugins(session, off, next).catch((e: Error) => onNotice(e.message))
  }

  return (
    <div className="session-plugins">
      <button
        className="ghost head"
        onClick={() => {
          setOpen(!open)
          save(KEYS.pluginsOpen, !open)
        }}
        title="Plugins whose tools and instructions the model sees in this chat"
      >
        {open ? '▾' : '▸'} Plugins
        <span className="muted">
          {' '}
          {list.length - off.length}/{list.length}
        </span>
      </button>
      {open && (
        <div className="rows">
          {list.map((p) => (
            <Fragment key={p.id}>
              <label
                title={[
                  p.tools.length ? `tools: ${p.tools.join(', ')}` : '',
                  p.context.length ? `context: ${p.context.join(', ')}` : '',
                ]
                  .filter(Boolean)
                  .join('\n')}
              >
                <input type="checkbox" checked={p.enabled} onChange={() => toggle(p.id)} />
                <span className="name">{p.id}</span>
                <span className="muted count">{p.tools.length || ''}</span>
              </label>
              {p.enabled &&
                (p.toolsets || []).map((t) => (
                  <label
                    key={t.id}
                    className="toolset"
                    title={[t.about, t.tools.length ? `tools: ${t.tools.join(', ')}` : '']
                      .filter(Boolean)
                      .join('\n')}
                  >
                    <input
                      type="checkbox"
                      checked={t.enabled}
                      onChange={() => toggleSet(p.id, t.id)}
                    />
                    <span className="name">{t.id}</span>
                    <span className="muted count">{t.tools.length || ''}</span>
                  </label>
                ))}
            </Fragment>
          ))}
          {running && <div className="muted note">Applies from the next model call</div>}
        </div>
      )}
    </div>
  )
}

/**
 * One message in the list: user bubble, assistant bubble (reasoning, Markdown, copy/regenerate),
 * tool card, banner or plugin-rendered event. `m` is the folded message (see events.ts).
 */
const Message = memo(function Message({
  m,
  isLast,
  running,
  onRegenerate,
  onRetry,
  onEdit,
  chatId,
  onDecide,
}: {
  m: Msg
  isLast: boolean
  running: boolean
  onRegenerate: () => void
  onRetry: () => void
  onEdit: (m: UserMsg, text: string) => void
  chatId: string | null
  onDecide: OnDecide
}) {
  const [editing, setEditing] = useState<string | null>(null) // text being edited (user messages)
  if (m.role === 'tool') {
    return (
      <div className="msg tool-msg">
        <ToolCard m={m} chatId={chatId} onDecide={onDecide} />
      </div>
    )
  }
  if (m.role === 'summary') {
    return (
      <div className="msg tool-msg" data-seq={m.seq}>
        <SummaryCard m={m} chatId={chatId} />
      </div>
    )
  }
  if (m.role === 'banner') {
    return <div className="banner-msg">{m.content}</div>
  }
  if (m.role === 'plugin') {
    return (
      <div className="msg tool-msg">
        <PluginEvent m={m} session={chatId} />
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
  const streaming = running && m.role === 'assistant' && !!m.draft
  return (
    <div className={`msg ${m.role}`} data-seq={m.seq}>
      <div className="bubble">
        {m.role === 'assistant' ? (
          <>
            <Reasoning m={m} streaming={streaming} />
            {m.content ? <Markdown>{m.content}</Markdown> : streaming && <Dots />}
            {m.error && (
              <div className="error">
                ⚠ {m.error}
                {isLast && !running && (
                  <button
                    className="retry"
                    onClick={onRetry}
                    title="Run the agent again from here (nothing is retyped or discarded)"
                  >
                    Retry
                  </button>
                )}
              </div>
            )}
            {!m.draft && m.content && (
              <div className="actions">
                <button onClick={() => navigator.clipboard.writeText(m.content)}>Copy</button>
                {isLast && !running && (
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
            {!!m.images?.length && (
              <div className="msg-images">
                {m.images.map((u, i) => (
                  <img key={i} src={u} alt="" />
                ))}
              </div>
            )}
            {editing !== null ? (
              <div className="edit">
                <textarea
                  autoFocus
                  value={editing}
                  rows={Math.min(12, editing.split('\n').length + 1)}
                  onChange={(e) => setEditing(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault()
                      onEdit(m, editing.trim())
                      setEditing(null)
                    } else if (e.key === 'Escape') {
                      setEditing(null)
                    }
                  }}
                />
                <div className="actions">
                  <button
                    disabled={!editing.trim() && !m.imageRefs?.length}
                    onClick={() => {
                      onEdit(m, editing.trim())
                      setEditing(null)
                    }}
                  >
                    Send
                  </button>
                  <button onClick={() => setEditing(null)}>Cancel</button>
                </div>
              </div>
            ) : (
              <>
                {m.steer && <div className="tag">added while the agent was working</div>}
                {m.content && <Markdown breaks>{m.content}</Markdown>}
                {!running && m.seq && (
                  <div className="actions">
                    <button
                      onClick={() => setEditing(m.content)}
                      title="Edit and resend: forks the chat just before this message"
                    >
                      Edit
                    </button>
                    <button
                      onClick={() => onEdit(m, m.content)}
                      title="Send this message again: forks the chat just before it"
                    >
                      Resend
                    </button>
                    {isLast && (
                      <button onClick={onRetry} title="No reply yet: run the agent on it now">
                        Retry
                      </button>
                    )}
                  </div>
                )}
              </>
            )}
          </>
        )}
      </div>
      {m.ts && !(m.role === 'assistant' && m.draft) && (
        <time
          className="msg-time"
          dateTime={new Date(m.ts * 1000).toISOString()}
          title={new Date(m.ts * 1000).toLocaleString()}
        >
          {msgTime(m.ts)}
        </time>
      )}
    </div>
  )
})

/**
 * A chat title that turns into a text box on click (or when `editing` is set from outside):
 * Enter or leaving the box saves, Escape cancels. No browser prompt() dialogs.
 *
 * @param props  onDoubleClick: edit on
 *   double-click only (a single click goes through, e.g. to select the chat)
 */
function EditableTitle({
  title,
  onSave,
  editing = false,
  onDone,
  className = '',
  hint,
  onDoubleClick = false,
}: {
  title: string
  onSave: (t: string) => void
  editing?: boolean
  onDone?: () => void
  className?: string
  hint?: string
  onDoubleClick?: boolean
}) {
  const [edit, setEdit] = useState(false)
  const [value, setValue] = useState(title)
  const open = edit || editing
  useEffect(() => {
    if (open) {
      setValue(title)
    }
  }, [open, title])
  /** Save a changed, non-empty title and leave edit mode. */
  const finish = (save: boolean) => {
    const t = value.trim()
    if (save && t && t !== title) {
      onSave(t)
    }
    setEdit(false)
    onDone?.()
  }
  if (!open) {
    return (
      <span
        className={`${className} editable-title`}
        title={hint || 'Click to rename'}
        onClick={(e) => {
          if (!onDoubleClick) {
            e.stopPropagation()
            setEdit(true)
          }
        }}
        onDoubleClick={(e) => {
          e.stopPropagation()
          setEdit(true)
        }}
      >
        {title}
      </span>
    )
  }
  return (
    <input
      className={`${className} title-input`}
      value={value}
      autoFocus
      maxLength={120}
      onClick={(e) => e.stopPropagation()}
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          finish(true)
        } else if (e.key === 'Escape') {
          finish(false)
        }
      }}
      onBlur={() => finish(true)}
    />
  )
}

/**
 * The side pane: one tab per open plugin panel (ui.panel). Every open panel stays mounted (hidden
 * when not active) so it keeps its state, e.g. a PDF's scroll position. The divider resizes it.
 */
function PanelPane({
  tabs,
  active,
  mounted,
  collapsed,
  onSelect,
  onCollapse,
  session,
  state,
}: {
  tabs: PanelEntry[]
  active: string | undefined
  mounted: Set<string>
  collapsed: boolean
  onSelect: (id: string) => void
  onCollapse: () => void
  session: string | null
  state: PaneState
}) {
  const [width, setWidth] = useState(() => load(KEYS.paneWidth, 480))
  return (
    <>
      <nav className={`pane-rail ${collapsed ? '' : 'hidden'}`} aria-label="Side panels">
        {tabs.map((t) => (
          <button
            key={t.id}
            className="ghost"
            title={t.title || t.id}
            onClick={() => onSelect(t.id)}
          >
            <Icon icon={t.icon} fallback={(t.title || t.id).slice(0, 1)} />
          </button>
        ))}
      </nav>
      <section className={`pane ${collapsed ? 'collapsed' : ''}`} style={{ width }}>
        <div
          className="pane-resize"
          onPointerDown={(e) => {
            e.preventDefault()
            const x0 = e.clientX
            const w0 = width
            let w = w0
            /** Follow the pointer while dragging. */
            const move = (ev: PointerEvent) => {
              w = Math.max(280, Math.min(window.innerWidth - 360, w0 + x0 - ev.clientX))
              setWidth(w)
            }
            /** Drop: stop following and remember the width. */
            const up = () => {
              window.removeEventListener('pointermove', move)
              window.removeEventListener('pointerup', up)
              save(KEYS.paneWidth, w)
            }
            window.addEventListener('pointermove', move)
            window.addEventListener('pointerup', up)
          }}
        />
        <div className="pane-tabs">
          {tabs.map((t) => (
            <div
              key={t.id}
              className={`pane-tab ${t.id === active ? 'active' : ''}`}
              onClick={() => onSelect(t.id)}
            >
              <span>
                {t.icon && <Icon icon={t.icon} className="icon tab-icon" />}
                {t.title || t.id}
              </span>
            </div>
          ))}
          <button className="ghost pane-fold" title="Collapse the panel" onClick={onCollapse}>
            »
          </button>
        </div>
        {tabs
          .filter((t) => mounted.has(t.id))
          .map((t) => (
            <PanelBody
              key={`${session}:${t.id}`}
              id={t.id}
              props={state.props?.[t.id]}
              saved={state.saved?.[t.id]}
              hidden={t.id !== active}
              session={session}
            />
          ))}
      </section>
    </>
  )
}

/**
 * The mounted module of one panel: ctx = {session, props, api}. The first mount gets the props the
 * panel last opened with, merged with what it saved (api.savePanelState); later updates get only
 * props from openPanel, so saving never feeds back into update().
 */
function PanelBody({
  id,
  props,
  saved,
  hidden,
  session,
}: {
  id: string
  props: Record<string, unknown> | undefined
  saved: Record<string, unknown> | undefined
  hidden: boolean
  session: string | null
}) {
  const ext = useContext(ExtContext)
  const mod = ext.panels[id]?.mod
  const api = useMemo(() => ext.makeApi(session, id), [ext, session, id])
  const first = useRef(true)
  const ctx = useMemo(() => {
    const p = first.current ? { ...(props || {}), ...(saved || {}) } : props || {}
    first.current = false
    return { session, props: p, api }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `saved` only seeds the first mount
  }, [session, props, api])
  return (
    <div className="pane-body" hidden={hidden}>
      {mod && <Mount mod={mod} ctx={ctx} className="pane-mount" />}
    </div>
  )
}

/**
 * The input box with image attachments and the tools / model / effort pickers. It keeps its own
 * state so typing never re-renders the message list.
 */
function Composer({
  streaming,
  prefill,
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
  toolbar = [],
  onToolbar,
  onUpload,
  onCommand,
  onComplete,
  pickerRef,
  output = null,
  onCloseOutput,
}: {
  streaming: boolean
  prefill: Prefill | null
  onSend: SendFn
  onStop: () => void
  models: string[]
  model: string
  onModel: (m: string) => void
  effort: string
  onEffort: (e: string) => void
  tools: ToolsMode
  onTools: (t: ToolsMode) => void
  toolsAvailable: boolean
  toolbar?: ToolbarEntry[]
  onToolbar: (t: ToolbarEntry) => void
  onUpload?: (f: File) => Promise<{ path: string; size: number; workdir: string }>
  onCommand?: (text: string) => 'ran' | 'unknown' | null
  onComplete?: (text: string) => Promise<Suggestion[]>
  pickerRef?: { current: (() => void) | null }
  output?: CmdOutput | null
  onCloseOutput?: () => void
}) {
  const [input, setInput] = useState('')
  const [sugg, setSugg] = useState<Suggestion[]>([]) // `/` popup: suggestions for what is typed
  const [sel, setSel] = useState(0)
  const [dismissed, setDismissed] = useState<string | null>(null) // text the popup was closed for (Escape)
  const suggSeq = useRef(0)
  const popupRef = useRef<HTMLUListElement>(null)
  const [images, setImages] = useState<string[]>([])
  const [meta, setMeta] = useState<MetaItem[]>([]) // provenance attached by plugins (e.g. a PDF selection)
  const [uploads, setUploads] = useState<Upload[]>([]) // files sent to the sandbox
  const [drag, setDrag] = useState(false)
  const ref = useRef<HTMLTextAreaElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  if (pickerRef) {
    pickerRef.current = () => fileRef.current?.click() // /upload
  }

  // `/` popup: ask for suggestions whenever the text looks like a command being typed
  useEffect(() => {
    const seq = ++suggSeq.current
    const t = input.trimStart()
    if (!onComplete || !t.startsWith('/') || t.startsWith('//') || t.includes('\n')) {
      setSugg([])
      return
    }
    onComplete(input).then((list) => {
      if (seq === suggSeq.current) {
        setSugg(list)
        setSel(0)
      }
    })
  }, [input, onComplete])
  const popup = sugg.length > 0 && dismissed !== input
  // keep the selected suggestion visible when ↑/↓ moves past the popup's edge
  useEffect(() => {
    popupRef.current?.children[sel]?.scrollIntoView({ block: 'nearest' })
  }, [sel, popup])
  /** Is the command name still being typed (no space yet)? */
  const typingName = /^\s*\/\S*$/.test(input)
  /** The box text after picking a suggestion. */
  const picked = (s: Suggestion) => (typingName ? s.value : applyArg(input, s.value, s.keepOpen))

  /** Put a suggestion in the box; `runIt`: run the command if nothing more is expected. */
  function accept(s: Suggestion, runIt = false) {
    const next = picked(s)
    if (runIt && !s.keepOpen) {
      submit({ text: next })
      return
    }
    setInput(next)
    ref.current?.focus()
  }

  // text handed back (a failed send, a message taken out of the queue): put it in the box
  useEffect(() => {
    if (prefill) {
      const text = prefill.text
      if (text) {
        // plugin attachments go after what is typed; text handed back goes before it
        setInput((cur) =>
          !cur.trim() ? text : prefill.append ? `${cur}\n${text}` : `${text}\n${cur}`,
        )
      }
      const { images: more = [], meta: extra = [] } = prefill
      if (more.length) {
        setImages((a) => [...more, ...a].slice(0, MAX_IMAGES))
      }
      if (extra.length) {
        setMeta((a) => [...a, ...extra].slice(0, 20))
      }
      ref.current?.focus()
    }
  }, [prefill])

  /**
   * Dropped, pasted or picked files: images become data URLs (max MAX_IMAGES) sent to the model;
   * anything else is uploaded into the sandbox workspace and noted in the message.
   */
  async function addFiles(fileList: FileList | File[]) {
    const all = [...fileList] // copy before any await
    const files = all.filter((f) => f.type.startsWith('image/'))
    for (const f of all.filter((x) => !x.type.startsWith('image/'))) {
      upload(f)
    }
    for (const f of files) {
      try {
        const url = await fileToDataUrl(f)
        setImages((a) => (a.length < MAX_IMAGES ? [...a, url] : a))
      } catch {
        alert(`Could not read image ${f.name || ''}`)
      }
    }
  }

  /** Upload one file into the sandbox; its chip shows progress, then the workspace path. */
  async function upload(f: File) {
    const key = `${Date.now()}:${Math.random()}`
    setUploads((a) => [...a, { key, name: f.name, size: f.size, status: 'uploading' }])
    /** Update this upload's chip. */
    const set = (patch: Partial<Upload>) =>
      setUploads((a) => a.map((u) => (u.key === key ? { ...u, ...patch } : u)))
    if (!onUpload) {
      set({ status: 'error', error: 'uploads are not available' })
      return
    }
    try {
      const r = await onUpload(f)
      set({ status: 'done', path: r.path, size: r.size, workdir: r.workdir })
    } catch (e) {
      set({ status: 'error', error: (e as Error).message })
    }
  }
  const uploading = uploads.some((u) => u.status === 'uploading')
  const uploaded = uploads.filter((u) => u.status === 'done')

  /**
   * Send the typed text and attached images, then clear the box. While the agent runs the message
   * is queued. A failed send hands the text back through `prefill`, so nothing has to be retyped.
   */
  const submit = ({ interrupt = false, text: boxText = input } = {}) => {
    // a slash command runs here and never reaches the model; attachments stay in the box
    const done = onCommand?.(boxText)
    if (done === 'ran') {
      setInput('')
      setSugg([])
      if (ref.current) {
        ref.current.style.height = 'auto'
      }
      return
    }
    if (done === 'unknown') {
      setInput(boxText)
      return // the notice explains; the text stays to be fixed
    }
    if (uploading) {
      return // wait until every file is in the sandbox
    }
    onCloseOutput?.() // a command's output is transitory: sending a message clears it
    const typed = unescape(boxText.trim()) // `//text` sends `/text`
    if (!typed && !images.length && !uploaded.length) {
      return
    }
    const note = uploaded
      .map((u) => `[uploaded to the sandbox: ${u.path} (${fmtBytes(u.size)}, under ${u.workdir})]`)
      .join('\n')
    const text = [note, typed].filter(Boolean).join('\n')
    const upMeta = uploaded.map((u) => ({
      kind: 'upload',
      cite: u.path,
      path: u.path,
      size: u.size,
    }))
    onSend(text, images, [...meta, ...upMeta], { interrupt: interrupt && streaming })
    setInput('')
    setImages([])
    setMeta([])
    setUploads((a) => a.filter((u) => u.status === 'uploading'))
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
        <CommandOutput out={output} onClose={() => (onCloseOutput?.(), ref.current?.focus())} />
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
          placeholder={
            streaming
              ? 'Add a message… (the agent reads it after its current step)'
              : 'Message…  (Enter to send, Shift+Enter for newline, / for commands; paste or drop images and files)'
          }
          onChange={(e) => {
            setInput(e.target.value)
            e.currentTarget.style.height = 'auto'
            e.currentTarget.style.height = Math.min(e.currentTarget.scrollHeight, 200) + 'px'
          }}
          onPaste={(e) => {
            const files = [...e.clipboardData.files]
            if (files.length) {
              e.preventDefault()
              addFiles(files)
            }
          }}
          onKeyDown={(e) => {
            if (popup && !e.nativeEvent.isComposing) {
              const s = sugg[Math.min(sel, sugg.length - 1)] ?? { value: '' }
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault()
                const d = e.key === 'ArrowDown' ? 1 : -1
                setSel((i) => (i + d + sugg.length) % sugg.length)
                return
              }
              if (e.key === 'Tab') {
                e.preventDefault()
                accept(s)
                return
              }
              if (e.key === 'Escape') {
                e.preventDefault()
                setDismissed(input)
                return
              }
              // Enter picks the suggestion unless the box already says it; then it runs
              if (e.key === 'Enter' && !e.shiftKey && picked(s).trim() !== input.trim()) {
                e.preventDefault()
                accept(s, true)
                return
              }
            }
            if (e.key === 'Escape' && output) {
              e.preventDefault()
              onCloseOutput?.()
              return
            }
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              // Ctrl/Cmd+Enter while the agent works: stop its current step and send now
              submit({ interrupt: e.ctrlKey || e.metaKey })
            }
          }}
        />
        {popup && (
          <ul className="cmd-popup" role="listbox" ref={popupRef}>
            {sugg.map((s, i) => (
              <li
                key={`${s.value}:${i}`}
                role="option"
                aria-selected={i === sel}
                className={i === sel ? 'sel' : ''}
                onMouseEnter={() => setSel(i)}
                onMouseDown={(e) => {
                  e.preventDefault() // keep focus in the box
                  accept(s)
                }}
              >
                <span className="cmd-name">{s.label || s.value.trim()}</span>
                {s.help && <span className="cmd-help">{s.help}</span>}
              </li>
            ))}
          </ul>
        )}
        {uploads.length > 0 && (
          <div className="meta-chips uploads">
            {uploads.map((u) => (
              <span
                className={`chip upload ${u.status}`}
                key={u.key}
                title={u.error || (u.path ? `${u.workdir}/${u.path}` : 'uploading…')}
              >
                {u.status === 'uploading' ? '… ' : u.status === 'error' ? '! ' : ''}
                {u.path || u.name} ({fmtBytes(u.size)}){u.status === 'error' ? `: ${u.error}` : ''}
                <button
                  onClick={() => setUploads((a) => a.filter((x) => x.key !== u.key))}
                  title="Leave out of the message (the file stays in the sandbox)"
                >
                  ✕
                </button>
              </span>
            ))}
          </div>
        )}
        {meta.length > 0 && (
          <div className="meta-chips">
            {meta.map((x, i) => (
              <span className="chip" key={i} title={JSON.stringify(x)}>
                {x.cite || x.title || x.kind || 'reference'}
                <button onClick={() => setMeta((a) => a.filter((_, j) => j !== i))} title="Remove">
                  ✕
                </button>
              </span>
            ))}
          </div>
        )}
        <div className="bar">
          {toolbar.map((t) => (
            <button
              key={`${t.plugin}:${t.id}`}
              className="ghost tb-btn"
              title={t.title}
              onClick={() => onToolbar(t)}
            >
              {/* label text always shows; prefer SVG icons: emoji need an emoji font */}
              {t.icon && <Icon icon={t.icon} className="icon tb-icon" />}
              {t.label || t.title}
            </button>
          ))}
          <button
            className="ghost"
            title={`Attach images (max ${MAX_IMAGES}) or files (uploaded to the sandbox)`}
            onClick={() => fileRef.current?.click()}
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
            </svg>
          </button>
          <input
            ref={fileRef}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              addFiles(e.currentTarget.files ?? [])
              e.currentTarget.value = ''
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
            onChange={(e) => onTools(e.target.value as ToolsMode)}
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
          {streaming && (
            <button className={input.trim() || images.length ? '' : 'primary'} onClick={onStop}>
              Stop
            </button>
          )}
          {(!streaming || input.trim() || images.length > 0) && (
            <button
              className="primary"
              onClick={(e) => submit({ interrupt: e.ctrlKey || e.metaKey })}
              disabled={uploading || (!input.trim() && !images.length && !uploaded.length)}
              title={
                streaming
                  ? 'The agent reads it after its current step. Ctrl+Enter (or Ctrl+click): stop the step and send now'
                  : undefined
              }
            >
              {streaming ? 'Queue' : 'Send'}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

/**
 * What a slash command showed (`ui.show(md, {title})`): help, /cost, /schedules… Transitory and
 * read-only; closed by Escape in the message box, by ✕, or by sending. Self-contained on purpose:
 * where it appears is decided only where it is rendered (now inside the message box, above the
 * input), so moving it means moving this one element.
 */
function CommandOutput({ out, onClose }: { out: CmdOutput | null; onClose: () => void }) {
  if (!out) {
    return null
  }
  return (
    <div className="cmd-panel" role="status" aria-label={out.title}>
      <div className="cmd-panel-head">
        <span className="cmd-panel-title">{out.title}</span>
        <span className="cmd-panel-hint">read-only · Esc to close</span>
        <button className="ghost" title="Close (Esc)" onClick={onClose}>
          ✕
        </button>
      </div>
      <div className="cmd-panel-body">
        <Markdown>{out.md}</Markdown>
      </div>
    </div>
  )
}

/** Environment variables each provider needs (shown in the settings dialog). */
const ENV_HINT: Record<Provider, string> = {
  azure: 'AZURE_API_ENDPOINT, AZURE_API_KEY, AZURE_API_VERSION, AZURE_API_MODEL',
  openai: 'OPENAI_API_ENDPOINT, OPENAI_API_KEY, OPENAI_API_MODEL',
  gemini: 'GEMINI_API_KEY, GEMINI_API_MODEL (GEMINI_API_ENDPOINT optional)',
  anthropic: 'ANTHROPIC_API_KEY, ANTHROPIC_API_MODEL (ANTHROPIC_API_ENDPOINT optional)',
}

/** Browser setting: toasts for notifications from the open chat too. */
function ToastSetting() {
  const [on, setOn] = useState(toastAlways)
  return (
    <label className="checkbox">
      <input
        type="checkbox"
        checked={on}
        onChange={(e) => {
          setToastAlways(e.target.checked)
          setOn(e.target.checked)
        }}
      />{' '}
      Toast notifications from the open chat too (critical ones always toast)
    </label>
  )
}

/**
 * This browser's LLM settings (provider, system prompt, temperature) and the server's LLM status;
 * shown at the top of the Config tab's LLM section.
 */
function LlmBrowserSettings({
  settings,
  onChange,
  config,
  configError,
}: {
  settings: Settings
  onChange: (s: Settings) => void
  config: LlmConfig | null
  configError: string
}) {
  const p = settings.provider
  const c = config?.[p]
  return (
    <fieldset className="envgroup">
      <legend>This browser</legend>
      <div>
        <label>Provider</label>
        <select
          value={p}
          onChange={(e) => onChange({ ...settings, provider: e.target.value as Provider })}
        >
          {providerChoices(config, p).map((id) => (
            <option key={id} value={id}>
              {providerLabel(id, config)}
            </option>
          ))}
        </select>

        <div className={`status ${c?.ok ? 'ok' : 'bad'}`}>
          {configError ? (
            configError
          ) : !c ? (
            'Checking…'
          ) : c.ok ? (
            <>
              Configured · endpoint <code>{c.endpoint}</code> · model <code>{c.model}</code>
            </>
          ) : (
            <>
              Missing settings (Settings → Config → Provider): <code>{c.missing.join(', ')}</code>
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
          {ENV_HINT[p] ? (
            <>
              Endpoint, key and model are server settings ({ENV_HINT[p]}), saved in the config file
              under <code>plugins.config.llm.providers.{p}</code>; a shell variable of that name
              overrides one. Optional: {`${p.toUpperCase()}_API_MODELS`} adds more choices to the
              model picker below the chat box. Azure deployments named claude* automatically use
              Anthropic's Messages API (services.ai.azure.com/anthropic). Edit them below, then
              restart.
            </>
          ) : (
            <>
              This provider is a named instance (<code>plugins.config.llm.instances.{p}</code>): its
              endpoint, key and models are server settings.
            </>
          )}{' '}
          Chats are stored on the server as append-only event logs (harness-data/sessions).
        </p>
        <ToastSetting />

        <p className="hint">These settings are kept in this browser.</p>
      </div>
    </fieldset>
  )
}

/**
 * Replace image URLs in messages by data URLs, so exported chats are self-contained.
 */
const inlineImages = async (messages: Msg[]): Promise<Msg[]> =>
  Promise.all(
    messages.map(async (m) => {
      if (m.role !== 'user' || !m.images?.length) {
        return m
      }
      const images = await Promise.all(
        m.images.map(async (u) => {
          if (u.startsWith('data:')) {
            return u
          }
          const b = await (await fetch(u)).blob()
          return new Promise<string>((res) => {
            const r = new FileReader()
            r.onload = () => res(String(r.result))
            r.readAsDataURL(b)
          })
        }),
      )
      return { ...m, images }
    }),
  )

/**
 * The root component.
 */
export default function App() {
  const [hello, setHello] = useState<Hello | null>(null)
  const [helloError, setHelloError] = useState('')
  const [sessions, setSessions] = useState<SessionSummary[]>([])
  const [sessionsLoaded, setSessionsLoaded] = useState(false)
  // feeds (sessions plugins write to: event streams, notifications) are listed apart from chats
  const chats = useMemo(() => sessions.filter((s) => !s.feed), [sessions])
  const feeds = useMemo(() => sessions.filter((s) => s.feed), [sessions])
  const [feedsOpen, setFeedsOpen] = useState(() => {
    try {
      return localStorage.getItem(FEEDS_OPEN_KEY) === '1'
    } catch {
      return false
    }
  })
  useEffect(() => {
    try {
      localStorage.setItem(FEEDS_OPEN_KEY, feedsOpen ? '1' : '0')
    } catch {
      // storage unavailable: the group just starts collapsed
    }
  }, [feedsOpen])
  const autoPicked = useRef(false)
  const created = useRef(new Set<string | null>()) // ids created here that the list may not show yet
  const [activeId, setActiveId] = useState<string | null>(() => load(KEYS.active, null))
  const activeFeed = feeds.some((s) => s.id === activeId)
  const activeIdRef = useRef(activeId)
  activeIdRef.current = activeId
  // browser defaults = what the last change was; new chats start from them
  const [defaults, setDefaults] = useState(() => mergeSettings(load(KEYS.settings, {})))
  const [pending, setPending] = useState<Record<string, FlatSettings>>({}) // session -> settings posted but not yet echoed
  const fileRef = useRef<HTMLInputElement>(null)
  const [showSettings, setShowSettings] = useState(false)
  const [settingsFocus, setSettingsFocus] = useState<string | null>(null) // plugin card to open in Settings
  const [sidebar, setSidebar] = useState(false) // mobile: chat list slid in
  const [sideCollapsed, setSideCollapsed] = useState(() => load(KEYS.sideCollapsed, false))
  const [config, setConfig] = useState<LlmConfig | null>(null)
  const [configError, setConfigError] = useState('')
  const [sandbox, setSandbox] = useState<SandboxHealth | null>(null)
  const [ext, setExt] = useState<Extensions>(EMPTY_EXT) // UI contributions of other plugins (extensions.ts)
  // side pane: every ui.panel is a tab; per chat we keep the active tab, the props each panel was
  // last opened with and the state it saved; `paneTick` re-renders after changes to the ref
  const paneRef = useRef<Record<string, PaneState>>(load(KEYS.paneState, {}))
  const [, setPaneTick] = useState(0)
  const [paneCollapsed, setPaneCollapsed] = useState(
    () => load(KEYS.paneCollapsed, false) || isNarrow(),
  )
  const mountedRef = useRef(new Map<string | null, Set<string>>()) // session -> panel ids mounted (lazily, on first show)
  const [renaming, setRenaming] = useState<string | null>(null) // session id whose sidebar title is being edited
  const [oldChats, setOldChats] = useState<{ messages?: unknown[] }[]>(() =>
    load<{ messages?: unknown[] }[]>(KEYS.convs, []).filter((c) => c.messages?.length),
  )
  const [notice, setNotice] = useState('')
  const [prefillValue, setPrefillValue] = useState<Prefill | null>(null) // text handed back to the composer
  const [cmdOut, setCmdOut] = useState<CmdOutput | null>(null) // what a slash command showed (/help, /cost…)
  const closeCmdOut = useCallback(() => setCmdOut(null), [])
  const setPrefill = (v: Prefill) => setPrefillValue({ ...v }) // new object each time: re-applies

  // ---- side-pane panels contributed by plugins (ui.panel) and the host API their modules get
  const extRef = useRef(ext)
  extRef.current = ext
  const sessionOffRef = useRef(new Set<string>()) // plugins off in the active chat (set further down)
  /** The pane state of a chat (created on demand), most recently touched last. */
  const paneOf = (session: string | null): PaneState => {
    const all = paneRef.current
    const key = String(session)
    const st = all[key] || { active: null, props: {}, saved: {} }
    delete all[key]
    all[key] = st
    const keys = Object.keys(all)
    for (const k of keys.slice(0, Math.max(0, keys.length - 100))) {
      delete all[k] // keep the last 100 chats
    }
    return st
  }
  /** Persist the pane state; `render` also re-renders. */
  const paneChanged = useCallback((render = true) => {
    save(KEYS.paneState, paneRef.current)
    if (render) {
      setPaneTick((t) => t + 1)
    }
  }, [])
  const foldPane = useCallback((v: boolean) => {
    setPaneCollapsed(v)
    if (!isNarrow()) {
      save(KEYS.paneCollapsed, v)
    }
  }, [])
  /** Show a tab (expanding the pane) without changing its props. */
  const selectPanel = useCallback(
    (id: string | undefined, session = activeIdRef.current) => {
      paneOf(session).active = id
      foldPane(false)
      paneChanged()
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [foldPane, paneChanged],
  )
  const openPanel = useCallback(
    (id: string, props: Record<string, unknown> = {}, session = activeIdRef.current) => {
      const panel = extRef.current.panels[id]
      if (!panel) {
        setNotice(`No plugin provides the panel "${id}"`)
        return
      }
      const owner = panel.plugin
      if (session === activeIdRef.current && sessionOffRef.current.has(owner)) {
        setNotice(`${owner} is switched off in this chat (Plugins, in the sidebar)`)
        return
      }
      const st = paneOf(session)
      st.props = { ...st.props, [id]: props }
      st.saved = { ...st.saved }
      delete st.saved[id] // new props win over what the panel saved for the old ones
      st.active = id
      foldPane(false)
      paneChanged()
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [foldPane, paneChanged],
  )
  /** Collapse the pane if `id` is the tab on screen (tabs themselves are fixed). */
  const closePanel = useCallback(
    (id: string | undefined, session = activeIdRef.current) => {
      const st = paneRef.current[String(session)]
      if (!st || !st.active || st.active === id) {
        foldPane(true)
      }
    },
    [foldPane],
  )
  /** A panel stores its live state (JSON) so a reload or chat switch restores it. */
  const savePanelState = useCallback(
    (id: string, state: Record<string, unknown>, session = activeIdRef.current) => {
      const st = paneOf(session)
      st.saved = { ...st.saved, [id]: state }
      paneChanged(false)
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [paneChanged],
  )
  const composer: UiApi['composer'] = useMemo(
    () => ({
      /** Add text (after what is typed), images (data URLs) and provenance to the message box. */
      attach: ({ text = '', images = [], meta = [] } = {}) =>
        setPrefillValue({
          text,
          images,
          meta: Array.isArray(meta) ? (meta as MetaItem[]) : [meta as MetaItem],
          append: true,
        }),
      focus: () => setPrefillValue({}),
    }),
    [],
  )
  const openSettings = useCallback((pluginId: string) => {
    setSettingsFocus(pluginId || null)
    setShowSettings(true)
  }, [])
  const sendRef = useRef<SendFn | null>(null) // send() of the latest render (set below)
  /** Host API sendMessage: the composer's send path (settings, queueing, a new chat if needed). */
  const sendMessage: UiApi['sendMessage'] = useCallback(
    (text, { images = [], meta = [], interrupt = false } = {}) =>
      sendRef.current?.(
        text,
        images,
        Array.isArray(meta) ? (meta as MetaItem[]) : meta ? [meta as MetaItem] : [],
        { interrupt },
      ) ?? Promise.resolve(),
    [],
  )
  /** Host API openChat(id): switch to a chat or feed the kernel has (ignored otherwise). */
  const openChat = useCallback((id: string) => {
    if (typeof id === 'string' && id) {
      setActiveId(id)
    }
  }, [])
  const extValue: ExtValue = useMemo(
    () => ({
      ...ext,
      /** The host API (ctx.api) for a chat, and for a panel when `panel` is given. */
      makeApi: (session: string | null, panel?: string) =>
        makeApi({
          session,
          panel,
          openPanel,
          closePanel,
          savePanelState,
          composer,
          openSettings,
          sendMessage,
          openChat,
        }),
    }),
    [ext, openPanel, closePanel, savePanelState, composer, openSettings, sendMessage, openChat],
  )
  /**
   * A composer toolbar button (ui.toolbar) was clicked: open its panel, or run its module.
   */
  function runToolbar(t: ToolbarEntry) {
    if (t.panel) {
      openPanel(t.panel, {})
    } else {
      t.mod?.run?.({ api: extValue.makeApi(activeIdRef.current) })
    }
  }

  // tools open panels through an ephemeral `ui.open` event (session.ts turns it into this)
  useEffect(() => {
    /** Open the panel a tool asked for, if it is for the chat on screen. */
    const on = (ev: Event) => {
      const d = (ev as CustomEvent).detail
      if (d?.panel && d.session === activeIdRef.current) {
        openPanel(d.panel, d.props || {})
      }
    }
    window.addEventListener('harness:ui.open', on)
    return () => window.removeEventListener('harness:ui.open', on)
  }, [openPanel])
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<SearchResult[] | null>(null) // search hits, null = not searching
  const [jump, setJump] = useState<{ id: string; seq: number } | null>(null) // seq to scroll to once the session has loaded
  const [archivedVersion, setArchivedVersion] = useState(0)
  const scrollRef = useRef<HTMLDivElement>(null)
  const innerRef = useRef<HTMLDivElement>(null)
  const stickRef = useRef(true) // follow new output (off once the user scrolls up)
  const lastTopRef = useRef(0)
  const [atBottom, setAtBottom] = useState(true)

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
      .catch((e: Error) => setHelloError(e.message))
    api
      .llmConfig()
      .then((c) => {
        setConfig(c)
        // the default provider is Azure; when the server has not set it up, use one it has
        const s = settingsRef.current
        const provider = usableProvider(c, s.provider)
        if (provider !== s.provider) {
          setSettings({ ...s, provider })
        }
      })
      .catch((e: Error) => setConfigError(e.message))
    refreshSessions()
    loadExtensions()
      .then(setExt)
      .catch(() => {})
    let t: ReturnType<typeof setTimeout> | undefined
    const off = api.onGlobal('session', () => {
      clearTimeout(t)
      t = setTimeout(refreshSessions, 300)
    })
    return () => {
      off()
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
      .catch((e: Error) => setSandbox({ ok: false, problems: [e.message] }))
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
      setActiveId(sessions[0]?.id ?? null)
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
    queued,
    error: sessionError,
    setRunning,
  } = useSession(known ? activeId : null)
  const messages = useMemo(() => fold(events, live, ext), [events, live, ext])
  const stats = useMemo(() => usageStats(events), [events])
  const pluginsVersion = useMemo(
    () => events.findLast((e) => e.kind === 'agent-loop.plugins')?.seq ?? 0,
    [events],
  )
  // the header's mode chip refetches when a mode or plugin switch event arrives or a run ends
  const modeVersion = useMemo(
    () =>
      `${events.findLast((e) => e.kind === 'agent-loop.mode')?.seq ?? 0}.${pluginsVersion}.${running ? 1 : 0}`,
    [events, pluginsVersion, running],
  )
  // plugins switched off in this chat: their side-pane tabs and toolbar buttons are hidden too
  // (the switch is per session; renderers and tool cards stay so old events still display)
  const [sessionOff, setSessionOff] = useState(() => new Set<string>())
  useEffect(() => {
    setSessionOff(new Set())
    if (!known || !activeId) {
      return
    }
    let gone = false
    api
      .sessionPlugins(activeId)
      .then((r) => !gone && setSessionOff(new Set(r.disabled || [])))
      .catch(() => {}) // no agent-loop: nothing is switched off
    return () => {
      gone = true
    }
  }, [known, activeId, pluginsVersion])
  sessionOffRef.current = sessionOff

  // per-session settings: the session's own (log, or a just-posted change) over browser defaults
  const stored = useMemo(() => sessionSettingsOf(events), [events])
  useEffect(() => {
    // the log caught up (our echo, or a change from another tab): stop overriding it locally
    setPending((p) => {
      if (!activeId || !(activeId in p)) {
        return p
      }
      const { [activeId]: _, ...rest } = p
      return rest
    })
  }, [stored]) // eslint-disable-line react-hooks/exhaustive-deps
  const settings = overlay(defaults, (activeId && pending[activeId]) || stored)
  const settingsRef = useRef(settings)
  settingsRef.current = settings
  const c = config?.[settings.provider]
  const models = c?.models || []
  const chosen = settings.models[settings.provider] ?? ''
  const model = models.includes(chosen) ? chosen : models[0] || ''

  /**
   * Change settings for the active session (persisted as an `agent-loop.settings` event) and make
   * them the defaults for new chats.
   *
   * @param next  full settings or an updater
   */
  const setSettings = (next: Settings | ((s: Settings) => Settings)) => {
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
    !messages.some((m) => m.role === 'assistant' && m.draft) &&
    !(last?.role === 'tool' && last.status === 'running')

  /** Scroll the chat to the newest output and follow it again. */
  const scrollToBottom = (smooth = false) => {
    const el = scrollRef.current
    stickRef.current = true
    setAtBottom(true)
    if (el) {
      el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' })
      lastTopRef.current = el.scrollTop
    }
  }

  /**
   * Scroll position changed (user or us). At the bottom → follow output; moved up while not at the
   * bottom → the user is reading, stop following. Content growing never moves scrollTop, so only
   * a real upward scroll (wheel, drag, keys, a search jump) turns following off.
   */
  const onMessagesScroll = (e: UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight
    if (dist < 32) {
      stickRef.current = true
    } else if (el.scrollTop < lastTopRef.current - 2) {
      stickRef.current = false
    }
    lastTopRef.current = el.scrollTop
    const bottom = dist < 32
    setAtBottom((v) => (v === bottom ? v : bottom))
  }

  useEffect(() => {
    const el = scrollRef.current
    if (el && stickRef.current) {
      el.scrollTop = el.scrollHeight
      lastTopRef.current = el.scrollTop
    }
  }, [messages, waiting])

  // content that grows after render (streamed markdown, images, diagrams, plugin blocks, the
  // composer shrinking the pane) keeps the view at the bottom while following
  useEffect(() => {
    const el = scrollRef.current
    const inner = innerRef.current
    if (!el || !inner || typeof ResizeObserver === 'undefined') {
      return
    }
    const ro = new ResizeObserver(() => {
      if (stickRef.current) {
        el.scrollTop = el.scrollHeight
        lastTopRef.current = el.scrollTop
      }
    })
    ro.observe(inner)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // opening another chat starts at its newest message
  useEffect(() => {
    stickRef.current = true
    setAtBottom(true)
    setCmdOut(null)
  }, [activeId])

  // a search hit was opened: scroll to the message and flash it
  useEffect(() => {
    if (!jump || jump.id !== activeId) {
      return
    }
    const el = scrollRef.current?.querySelector(`[data-seq="${jump.seq}"]`)
    if (el) {
      stickRef.current = false
      el.scrollIntoView({ block: 'center' })
      el.classList.add('flash')
      setTimeout(() => el.classList.remove('flash'), 1600)
      setJump(null)
    }
  }, [messages, jump, activeId])

  // search across sessions (debounced)
  useEffect(() => {
    const q = query.trim()
    if (!q) {
      setResults(null)
      return undefined
    }
    const t = setTimeout(() => {
      api
        .searchSessions(q)
        .then(setResults)
        .catch((e) => setNotice(e.message))
    }, 250)
    return () => clearTimeout(t)
  }, [query])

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

  /**
   * Send a user message. Idle: it starts the agent. During a run: it is queued and the agent reads
   * it after its current tool step (or in the next run). A failed send puts the text back in the box.
   */
  async function send(
    text: string,
    images: ImageRef[] = [],
    meta: MetaItem[] = [],
    { interrupt = false }: { interrupt?: boolean } = {},
  ) {
    if (!text && !images.length) {
      return
    }
    stickRef.current = true
    const wasRunning = running
    try {
      const id = await ensureSession()
      if (!wasRunning) {
        setRunning(true)
      }
      // queue: true is safe when idle too (the server only queues while a run is active)
      const r = await api.sendMessage(id, {
        text,
        images,
        ...(meta.length ? { meta } : {}),
        settings: currentSettings(),
        queue: true,
        ...(interrupt ? { interrupt: true } : {}),
      })
      if (r.queued && !wasRunning) {
        setRunning(true)
      }
      refreshSessions()
    } catch (e) {
      if (!wasRunning) {
        setRunning(false)
      }
      setNotice(`Not sent: ${(e as Error).message}`)
      // images handed back: data URLs (stored blobs cannot go back into the box)
      setPrefill({ text, images: images.filter((x): x is string => typeof x === 'string'), meta })
    }
  }

  sendRef.current = send

  /** Run the agent again where the session stands (after an error, or a run cut short). */
  async function retry() {
    if (running || !activeId) {
      return
    }
    try {
      setRunning(true)
      await api.wake(activeId, currentSettings())
    } catch (e) {
      setRunning(false)
      setNotice((e as Error).message)
    }
  }

  /**
   * Edit or resend a user message: fork the chat just before it and send the (new) text there,
   * with the original images. The old branch stays as it was.
   *
   * @param m  folded user message (seq, imageRefs)
   */
  async function editMessage(m: UserMsg, text: string) {
    if (running || !activeId || (!text && !m.imageRefs?.length)) {
      return
    }
    try {
      const id = await api.forkSession(activeId, m.seq - 1, active?.title)
      created.current.add(id)
      await refreshSessions()
      stickRef.current = true
      setActiveId(id)
      setRunning(true)
      await api.sendMessage(id, { text, images: m.imageRefs || [], settings: currentSettings() })
    } catch (e) {
      setRunning(false)
      setNotice((e as Error).message)
    }
  }

  /** Take a queued message back into the input box. */
  async function unqueueMessage(q: QueuedMessage) {
    if (!activeId) {
      return
    }
    try {
      const r = await api.unqueue(activeId, q.id)
      setPrefill({ text: r.text || '' })
    } catch (e) {
      setNotice((e as Error).message)
    }
  }
  const retryRef = useRef(retry)
  retryRef.current = retry
  const onRetry = useCallback(() => retryRef.current(), [])
  const editRef = useRef(editMessage)
  editRef.current = editMessage
  const onEdit = useCallback((m: UserMsg, text: string) => editRef.current(m, text), [])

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
      setNotice((e as Error).message)
    }
  }
  const regenRef = useRef(regenerate)
  regenRef.current = regenerate
  const onRegenerate = useCallback(() => regenRef.current(), [])
  const onStop = useCallback(() => {
    if (activeId) {
      api.stop(activeId)
    }
  }, [activeId])

  const onDecide: OnDecide = useCallback(
    (callId, decision, args) => {
      if (!activeId) {
        return
      }
      api
        .decide(activeId, callId, {
          granted: decision !== 'deny',
          remember: decision === 'always' || decision === 'plugin',
          ...(decision === 'plugin' ? { scope: 'plugin' } : {}),
          ...(args ? { args } : {}),
        })
        .catch((e: Error) => setNotice(e.message))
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
      setNotice((e as Error).message)
    }
  }

  /** Delete a session (not while it is running). */
  async function deleteChat(id: string) {
    if (running && id === activeId) {
      return
    }
    try {
      await api.deleteSession(id)
    } catch (e) {
      return setNotice((e as Error).message)
    }
    await refreshSessions()
    if (id === activeId) {
      setActiveId(sessions.find((s) => s.id !== id)?.id ?? null)
    }
  }

  /** Archive a session: it leaves the list (Archived section); a running one is stopped. */
  async function archiveChat(id: string | null) {
    if (!id) {
      return
    }
    try {
      await api.archiveSession(id)
    } catch (e) {
      return setNotice((e as Error).message)
    }
    await refreshSessions()
    setArchivedVersion((v) => v + 1)
    if (id === activeId) {
      setActiveId(sessions.find((s) => s.id !== id)?.id ?? null)
    }
  }

  /** Rename a session (from the inline title editors). */
  async function renameChat(id: string | null, title: string) {
    if (!id) {
      return
    }
    try {
      await api.renameSession(id, title)
    } catch (e) {
      setNotice(`Rename failed: ${(e as Error).message}`)
    }
    refreshSessions()
  }

  /** Import chats from a JSON file chosen by the user. */
  async function onImport(e: ChangeEvent<HTMLInputElement>) {
    const f = e.currentTarget.files?.[0]
    e.currentTarget.value = ''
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
      alert('Import failed: ' + (err as Error).message)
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
      setNotice('Import failed: ' + (err as Error).message)
    }
  }

  /** Export the active chat as JSON ("json") or Markdown ("md"). */
  async function exportActive(kind: 'json' | 'md') {
    if (!active) {
      return
    }
    const conv = {
      id: active.id,
      title: active.title,
      messages: (await inlineImages(
        messages.filter(
          (m) => m.role === 'user' || m.role === 'tool' || (m.role === 'assistant' && !m.draft),
        ),
      )) as ExportMessage[],
      updated: Date.now(),
    }
    if (kind === 'md') {
      exportMarkdown(conv)
    } else {
      exportJson([conv], `${active.title.slice(0, 30)}.json`)
    }
  }

  /** Fork the chat at its latest event and switch to the copy. */
  async function forkHere(title?: string) {
    if (!activeId) {
      return
    }
    const at = events[events.length - 1]?.seq ?? 0
    const id = await api.forkSession(activeId, at, title || active?.title)
    created.current.add(id)
    await refreshSessions()
    setActiveId(id)
  }

  // ---- slash commands (commands.ts, builtins.ts): built-ins plus plugins' ui.command
  const commands = useMemo(() => buildRegistry(BUILTINS, ext.commands), [ext.commands])
  const runningRef = useRef(running)
  runningRef.current = running
  const cmdUiRef = useRef<AppUi | null>(null)
  const pickerRef = useRef<(() => void) | null>(null) // the composer's file picker (/upload)
  // rebuilt every render so commands see current state; methods read refs where they await
  cmdUiRef.current = {
    notice: setNotice,
    /** Show a command's markdown output in the output dialog. */
    show: (md: string, o: { title?: string } = {}) =>
      setCmdOut({ md: String(md), title: o.title || 'Output' }),
    session: () => activeIdRef.current,
    ensureSession,
    running: () => runningRef.current,
    events: () => events,
    stats: () => stats,
    settings: () => ({ ...settingsRef.current, model }),
    models: () => models,
    effortOptions: EFFORT_OPTIONS,
    /** Set the model of the current provider. */
    setModel: (m: string) =>
      setSettings((s) => ({ ...s, models: { ...s.models, [s.provider]: m } })),
    setEffort: (e: string) => setSettings((s) => ({ ...s, effort: e })),
    setTools: (t: ToolsMode) => setSettings((s) => ({ ...s, tools: t })),
    newChat: addChat,
    fork: forkHere,
    archive: () => archiveChat(activeIdRef.current),
    rename: (t: string) => renameChat(activeIdRef.current, t),
    exportChat: exportActive,
    retry,
    regenerate,
    stop: () => activeIdRef.current && api.stop(activeIdRef.current),
    pickFiles: () => pickerRef.current?.(),
    pluginOff: (id: string) => sessionOffRef.current.has(id),
    commands: () => commands,
  }
  /**
   * Composer text was submitted: run it if it is a command.
   *
   * @returns null: not a command, send it as a message
   */
  const onCommand = useCallback(
    (text: string): 'ran' | 'unknown' | null => {
      const hit = resolve(text, commands)
      if (!hit) {
        return null
      }
      if (!hit.cmd) {
        setNotice(
          `Unknown command /${hit.name}: /help lists them; start with // to send it as text`,
        )
        return 'unknown'
      }
      setCmdOut(null)
      const base = cmdUiRef.current
      if (!base) {
        return null
      }
      // output titled by the command that showed it, unless the command names it
      const ui: AppUi = {
        ...base,
        /** Show output titled by the command, unless it names a title. */
        show: (md: string, o: { title?: string } = {}) =>
          base.show(md, { ...o, title: o.title || `/${hit.name}` }),
      }
      runCommand({ ...hit, cmd: hit.cmd }, { api: extValue.makeApi(ui.session()), ui })
      return 'ran'
    },
    [commands, extValue],
  )
  /** Suggestions for the composer's `/` popup. */
  const onComplete = useCallback(
    async (text: string): Promise<Suggestion[]> => {
      const ui = cmdUiRef.current
      return ui ? complete(text, commands, { api: extValue.makeApi(activeIdRef.current), ui }) : []
    },
    [commands, extValue],
  )

  const envError =
    configError ||
    (c && !c.ok
      ? `${providerLabel(settings.provider, config)} is not configured: ${c.missing.join(', ')} missing. Set them in Settings → Config → Provider (saved in the config file) and restart.`
      : '')

  // side pane: tabs are the registered panels of plugins on in this chat; mount each lazily,
  // keep it mounted per chat
  const tabs = Object.values(ext.panels)
    .filter((t) => !sessionOff.has(t.plugin))
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
  const toolbar = ext.toolbar.filter((t) => !sessionOff.has(t.plugin))
  const paneState: PaneState = paneRef.current[String(activeId)] || { props: {}, saved: {} }
  const activePanel = tabs.find((t) => t.id === paneState.active)?.id ?? tabs[0]?.id
  let mounted = mountedRef.current.get(activeId)
  if (!mounted) {
    mounted = new Set()
    mountedRef.current.set(activeId, mounted)
  }
  if (activePanel && !paneCollapsed) {
    mounted.add(activePanel)
  }
  /** ☰: slide the chat list in on phones, fold it to a rail on desktop. */
  const toggleSide = () => {
    if (isNarrow()) {
      setSidebar((v) => !v)
    } else {
      setSideCollapsed((v) => {
        save(KEYS.sideCollapsed, !v)
        return !v
      })
    }
  }

  /** One chat or feed in the sidebar list. */
  const sessionItem = (s: SessionSummary) => (
    <div
      key={s.id}
      className={`item ${s.id === activeId ? 'active' : ''}`}
      onClick={() => {
        // runs live on the server: switching chats never stops one
        setActiveId(s.id)
        setSidebar(false)
      }}
    >
      <span className="title">
        {s.fork ? '⑂ ' : ''}
        <EditableTitle
          title={s.title}
          editing={renaming === s.id}
          onDone={() => setRenaming(null)}
          onSave={(t) => renameChat(s.id, t)}
          hint="Double-click (or ✎) to rename"
          onDoubleClick
        />
      </span>
      <button
        className="ghost rename"
        onClick={(e) => {
          e.stopPropagation()
          setRenaming(s.id)
        }}
        title="Rename"
      >
        ✎
      </button>
      <button
        className="ghost"
        onClick={(e) => {
          e.stopPropagation()
          archiveChat(s.id)
        }}
        title="Archive (restore it from Archived below)"
      >
        ⤓
      </button>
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
  )

  return (
    <ExtContext.Provider value={extValue}>
      <div
        className={`app ${tabs.length && !paneCollapsed ? 'with-pane' : ''} ${sideCollapsed ? 'side-collapsed' : ''}`}
      >
        <nav className="side-rail" aria-label="Chats">
          <button className="ghost" title="Show chats" onClick={toggleSide}>
            »
          </button>
          <button className="ghost" title="New chat" onClick={addChat}>
            +
          </button>
          <button className="ghost" title="Settings" onClick={() => setShowSettings(true)}>
            ⚙
          </button>
        </nav>
        <aside className={sidebar ? 'open' : ''}>
          <div className="side-top">
            <button className="primary wide" onClick={addChat}>
              + New chat
            </button>
            <button className="ghost side-fold" title="Hide chats" onClick={toggleSide}>
              «
            </button>
          </div>
          <input
            className="search"
            type="search"
            placeholder="Search chats…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === 'Escape' && setQuery('')}
          />
          {results && (
            <div className="list results">
              {!results.length && <div className="muted">No matches</div>}
              {results.map((r) => (
                <div key={r.id} className={`result ${r.id === activeId ? 'active' : ''}`}>
                  <div
                    className="title"
                    onClick={() => {
                      setActiveId(r.id)
                      setSidebar(false)
                    }}
                  >
                    {r.title}
                  </div>
                  {r.hits.map((h) => (
                    <div
                      key={h.seq}
                      className={`hit ${h.kind}`}
                      onClick={() => {
                        setJump({ id: r.id, seq: h.seq })
                        setActiveId(r.id)
                        setSidebar(false)
                      }}
                    >
                      {h.snippet}
                    </div>
                  ))}
                </div>
              ))}
            </div>
          )}
          <ArchivedChats
            version={archivedVersion}
            onRestored={async (id) => {
              await refreshSessions()
              setActiveId(id)
            }}
            onNotice={setNotice}
          />
          <div className="list" hidden={!!results}>
            {chats.map((s) => sessionItem(s))}
            {feeds.length > 0 && (
              <details
                className="feeds"
                open={feedsOpen}
                onToggle={(e) => setFeedsOpen(e.currentTarget.open)}
              >
                <summary title="Sessions plugins write to (event streams, notifications); not chats">
                  Feeds ({feeds.length})
                </summary>
                {feeds.map((s) => sessionItem(s))}
              </details>
            )}
          </div>
          <div className="foot">
            <SessionPlugins
              session={known ? activeId : null}
              version={pluginsVersion}
              running={running}
              onNotice={setNotice}
              onChange={(off) => setSessionOff(new Set(off))}
            />
            <button className="ghost" onClick={() => setShowSettings(true)}>
              ⚙ Settings
            </button>
            {ext.links.length > 0 && (
              <div className="links">
                {ext.links.map((l) => (
                  <button
                    key={l.href}
                    type="button"
                    className="ghost"
                    onClick={() => window.open(l.href, '_blank', 'noopener,noreferrer')}
                  >
                    {l.title}
                  </button>
                  /* <a key={l.href} href={l.href} target="_blank" rel="noreferrer"> */
                  /*   {l.title} */
                  /* </a> */
                ))}
              </div>
            )}
            {/* NOTE: This should be in settings somewhere /*}
            {/* <button */}
            {/*   className="ghost" */}
            {/*   onClick={() => fileRef.current?.click()} */}
            {/*   title="Import chats from a JSON export" */}
            {/* > */}
            {/*   ⬆ Import */}
            {/* </button> */}
            {/* <input */}
            {/*   ref={fileRef} */}
            {/*   type="file" */}
            {/*   accept="application/json,.json" */}
            {/*   hidden */}
            {/*   onChange={onImport} */}
            {/* /> */}
          </div>
        </aside>

        <main>
          <header>
            <button className="ghost menu" title="Chats" onClick={toggleSide}>
              ☰
            </button>
            {tabs.length > 0 && paneCollapsed && (
              <button
                className="ghost pane-toggle"
                title="Show the side panel"
                onClick={() => selectPanel(activePanel)}
              >
                <Icon icon={activePanel ? ext.panels[activePanel]?.icon : undefined} fallback="▤" />
              </button>
            )}
            {active && (
              <EditableTitle
                className="chat-title"
                title={active.title}
                onSave={(t) => renameChat(active.id, t)}
              />
            )}
            <span className="model">
              {active ? ' · ' : ''}
              {settings.provider === 'azure'
                ? 'Azure'
                : providerLabel(settings.provider, config)} · {model || 'no model'}
            </span>
            <span className="spacer" />
            {active && known && (
              <ModeChip session={active.id} version={modeVersion} onNotice={setNotice} />
            )}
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
          {settings.tools !== 'off' && sandbox && (!sandbox.ok || !!sandbox.warnings?.length) && (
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

          <div className="messages-wrap">
            <div className="messages" ref={scrollRef} onScroll={onMessagesScroll}>
              <div ref={innerRef}>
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
                        onRetry={onRetry}
                        onEdit={onEdit}
                        chatId={activeId}
                        onDecide={onDecide}
                      />
                    ))
                  : null}
                {waiting && (
                  <div className="msg assistant">
                    <div className="bubble">
                      <Dots />
                      {live.retry && <RetryNote r={live.retry} />}
                    </div>
                  </div>
                )}
                {!messages.length && !waiting && (
                  <div className="empty">
                    <h1>How can I help?</h1>
                  </div>
                )}
              </div>
            </div>
            {!atBottom && messages.length > 0 && (
              <button
                className="to-bottom"
                title="Scroll to the newest message"
                aria-label="Scroll to bottom"
                onClick={() => scrollToBottom(true)}
              >
                ↓{running && <span className="dot" />}
              </button>
            )}
          </div>

          {queued.length > 0 && (
            <div className="queued">
              {queued.map((q) => (
                <div key={q.id} className="queued-item">
                  <span className="tag">queued</span>
                  <span className="text">
                    {q.text || ''}
                    {q.images ? ` (+${q.images} image${q.images > 1 ? 's' : ''})` : ''}
                  </span>
                  <button
                    className="ghost"
                    title="Send now: stop the agent's current step (all queued messages are sent)"
                    onClick={onStop}
                  >
                    ⚡
                  </button>
                  <button
                    className="ghost"
                    title="Take it back into the input box"
                    onClick={() => unqueueMessage(q)}
                  >
                    ✕
                  </button>
                </div>
              ))}
            </div>
          )}
          {agentAvailable && !activeFeed && (
            <StatsBar stats={stats} session={activeId} running={running} onNotice={setNotice} />
          )}
          {activeFeed ? (
            <div className="feed-note">
              A feed: plugins write here (event streams, notifications). Nothing typed here would
              reach an agent, so there is no message box. Open a chat to ask about it.
            </div>
          ) : (
            <Composer
              toolbar={toolbar}
              onToolbar={runToolbar}
              streaming={running}
              prefill={prefillValue}
              onSend={send}
              onStop={onStop}
              models={models}
              model={model}
              onModel={(m) =>
                setSettings((s) => ({ ...s, models: { ...s.models, [s.provider]: m } }))
              }
              effort={settings.effort}
              onEffort={(e) => setSettings((s) => ({ ...s, effort: e }))}
              tools={settings.tools}
              onTools={(t) => setSettings((s) => ({ ...s, tools: t }))}
              toolsAvailable={toolsAvailable}
              onUpload={async (file) => api.uploadFile(await ensureSession(), file)}
              onCommand={onCommand}
              onComplete={onComplete}
              pickerRef={pickerRef}
              output={cmdOut}
              onCloseOutput={closeCmdOut}
            />
          )}
        </main>

        {tabs.length > 0 && (
          <PanelPane
            tabs={tabs}
            active={activePanel}
            mounted={mounted}
            collapsed={paneCollapsed}
            onSelect={(id) => selectPanel(id)}
            onCollapse={() => foldPane(true)}
            session={activeId}
            state={paneState}
          />
        )}

        <Toasts activeId={activeId} onOpenSession={setActiveId} />

        <Requests
          activeId={activeId}
          hidden={showSettings}
          ready={!!hello}
          onOpenSession={setActiveId}
        />

        {showSettings && (
          <ConfigEditor
            focus={settingsFocus}
            onClose={() => {
              setShowSettings(false)
              setSettingsFocus(null)
            }}
            llm={
              <LlmBrowserSettings
                settings={settings}
                onChange={setSettings}
                config={config}
                configError={configError}
              />
            }
          />
        )}
      </div>
    </ExtContext.Provider>
  )
}
