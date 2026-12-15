/**
 * Folds the session log (+ live ephemeral events) into the message list the UI renders.
 * The log is the only source of truth; this file never invents state.
 *
 * Example:
 *   fold([{ seq: 1, kind: 'user', payload: { text: 'hi' } }])
 *   // [ { id: 'e1', seq: 1, role: 'user', content: 'hi' } ]
 */
import { blobUrl } from './api.ts'
import { costOf } from './pricing.ts'
import { dict } from './util.ts'
import type {
  Extensions,
  ImageRef,
  LastUsage,
  LiveState,
  Msg,
  PluginMsg,
  ToolMsg,
  ToolStatus,
  UiEvent,
  UiModule,
  UsageStats,
} from './types.ts'

/* eslint-disable @typescript-eslint/no-explicit-any -- payloads are whatever the log holds */

/** The fields of a tool_result payload fold() reads. */
interface ResultPayload {
  aborted?: boolean
  denied?: boolean
  interrupted?: boolean
  ok?: boolean
}

/**
 * Status of a tool message once its result arrived.
 *
 * @param p  payload of the tool_result event
 */
function resultStatus(p: ResultPayload): ToolStatus {
  if (p.aborted) {
    return 'cancelled'
  }
  if (p.denied) {
    return 'denied'
  }
  if (p.interrupted) {
    return 'interrupted'
  }
  return p.ok ? 'done' : 'error'
}

/**
 * Turn events into UI messages (role user | assistant | tool | banner | plugin).
 *
 * @param events  persisted events of one session branch
 * @param live  ephemeral state (tool output, streamed text)
 * @param ext  plugin renderers (extensions.ts): kinds they draw, and kinds that attach to their
 *   blocks by `foldKey`. A plain Set of kinds also works (no grouping).
 */
export function fold(
  events: UiEvent[],
  live: Partial<LiveState> = {},
  ext: Set<string> | Partial<Pick<Extensions, 'renderers' | 'attach'>> = new Set(),
): Msg[] {
  const out: (Msg | null)[] = []
  const calls = new Map<string, ToolMsg>()
  const renderers = ext instanceof Set ? dict<never>() : ext.renderers || dict<never>()
  const rendererKinds = ext instanceof Set ? ext : new Set(Object.keys(renderers))
  const attach = ext instanceof Set ? dict<never>() : ext.attach || dict<never>()
  const at = new Map<PluginMsg, number>() // plugin block -> its index in out (for merges)
  const groups = new Map<UiModule | undefined, Map<unknown, PluginMsg>>() // module -> Map(foldKey -> plugin block)
  /** The module's group key for an event (undefined: no grouping). */
  const keyOf = (mod: UiModule | undefined, e: UiEvent): unknown => {
    try {
      return mod?.foldKey?.(e) ?? undefined
    } catch {
      return undefined
    }
  }
  /**
   * A plugin block for an event its renderer draws. With a `foldKey`, the block collects
   * `related` events (kinds in `also`). With `merge` on the contribution, a later event of the
   * same kind and key joins the existing block instead of adding one: the block's `event` becomes
   * the newest, `related` keeps all of them in order, and the block moves to the newest position.
   */
  const pluginBlock = (e: UiEvent) => {
    const r = renderers[e.kind]
    const mod = r?.mod
    const key = keyOf(mod, e)
    const prev = key !== undefined && r?.merge ? groups.get(mod)?.get(key) : undefined
    if (prev && prev.kind === e.kind) {
      out[at.get(prev) ?? -1] = null // moved to the end below (holes removed before returning)
      at.set(prev, out.length)
      prev.event = e
      prev.seq = e.seq
      prev.related?.push(e)
      out.push(prev)
      return
    }
    const block: PluginMsg = { id: `e${e.seq}`, seq: e.seq, role: 'plugin', kind: e.kind, event: e }
    if (key !== undefined) {
      block.related = r?.merge ? [e] : []
      let group = groups.get(mod)
      if (!group) {
        group = new Map()
        groups.set(mod, group)
      }
      group.set(key, block)
    }
    at.set(block, out.length)
    out.push(block)
  }
  /** Image reference (data URL string or stored blob) -> URL. */
  const img = (x: ImageRef) => (typeof x === 'string' ? x : blobUrl(x))
  // summaries a compaction event accounts for are drawn by it, not on their own
  const covered = new Set<number>()
  for (const e of events) {
    if (e.kind === 'agent-loop.compaction') {
      const p: any = e.payload
      for (const n of [...(p?.summaries || []), p?.merge?.seq]) {
        if (typeof n === 'number') {
          covered.add(n)
        }
      }
    }
  }
  let lastMode = ''
  for (const e of events) {
    const p: any = e.payload
    switch (e.kind) {
      case 'agent-loop.mode': {
        // a one-line note when the mode changes (plain text: the reason can hold model text)
        const mode = typeof p?.mode === 'string' ? p.mode : ''
        if (mode && mode !== lastMode) {
          const by = e.actor === 'user' ? 'you' : e.actor === 'agent' ? 'the agent' : 'auto'
          const why = typeof p.reason === 'string' && p.reason ? `: ${p.reason.slice(0, 200)}` : ''
          out.push({
            id: `e${e.seq}`,
            seq: e.seq,
            role: 'banner',
            content: `Mode ${mode} (${by})${why}`,
          })
        }
        if (mode) {
          lastMode = mode
        }
        break
      }
      case 'agent-loop.compaction':
        out.push({ id: `e${e.seq}`, seq: e.seq, role: 'summary', ts: e.ts, compaction: p || {} })
        break
      case 'summary':
        if (!covered.has(e.seq)) {
          out.push({
            id: `e${e.seq}`,
            seq: e.seq,
            role: 'summary',
            ts: e.ts,
            compaction: null,
            summary: p || {},
          })
        }
        break
      case 'user':
        out.push({
          id: `e${e.seq}`,
          seq: e.seq,
          role: 'user',
          ts: e.ts,
          content: p.text || '',
          ...(p.images?.length ? { images: p.images.map(img), imageRefs: p.images } : {}),
          ...(p.steer ? { steer: true } : {}),
        })
        break
      case 'assistant':
        out.push({
          id: `e${e.seq}`,
          seq: e.seq,
          role: 'assistant',
          ts: e.ts,
          content: p.text || '',
          stream: p.stream,
          ...(p.reasoning ? { reasoning: p.reasoning } : {}),
          ...(p.usage?.completion_tokens_details?.reasoning_tokens
            ? { reasoningTokens: p.usage.completion_tokens_details.reasoning_tokens }
            : {}),
          ...(p.tool_calls?.length ? { toolCalls: p.tool_calls } : {}),
        })
        break
      case 'tool_call': {
        const m: ToolMsg = {
          id: `e${e.seq}`,
          seq: e.seq,
          session: e.session,
          role: 'tool',
          toolCallId: p.call_id,
          name: p.name,
          tier: p.tier,
          args: p.args ?? null,
          argError: p.args_raw !== undefined ? 'arguments were not valid JSON' : '',
          status: 'running',
          content: '',
          stdout: '',
          stderr: '',
        }
        calls.set(p.call_id, m)
        out.push(m)
        break
      }
      case 'approval_request': {
        const m = calls.get(p.call_id)
        if (m) {
          m.status = 'pending'
          m.approvalReason = p.reason
          m.owner = p.owner // plugin that registered the tool ("Allow all <owner>")
        }
        break
      }
      case 'approval': {
        const m = calls.get(p.call_id)
        if (m && p.granted) {
          m.status = 'running'
          if (p.args) {
            m.args = p.args // the approver edited the arguments before running
            m.edited = true
          }
        }
        break
      }
      case 'tool_result': {
        const m = calls.get(p.call_id)
        if (!m) {
          break
        }
        const d = p.data || {}
        m.status = resultStatus(p)
        Object.assign(m, {
          content: p.content,
          isError: !p.ok,
          exitCode: d.exitCode ?? null,
          durationMs: d.durationMs ?? p.duration_ms ?? null,
          files: d.files || [],
          stdout: d.stdout || '',
          stderr: d.stderr || '',
        })
        break
      }
      case 'notify':
      case 'inject':
        if (e.kind === 'notify' && p.data?.qid && rendererKinds.has('notify.question')) {
          break // an ask_user question: its own card shows it
        }
        if (e.kind === 'notify' && rendererKinds.has('notify')) {
          pluginBlock(e) // the notify plugin's card (level, time, source, links)
          break
        }
        out.push({
          id: `e${e.seq}`,
          seq: e.seq,
          role: 'banner',
          content: p.text || `${p.source || ''} ${p.event || ''}`.trim() || p.message || '',
        })
        break
      case 'error':
        out.push({
          id: `e${e.seq}`,
          seq: e.seq,
          role: 'assistant',
          ts: e.ts,
          content: '',
          error: p.message,
        })
        break
      case 'system':
      case 'meta':
      case 'session':
      case 'thinking':
      case 'note':
        break
      default:
        if (rendererKinds.has(e.kind)) {
          pluginBlock(e)
        } else if (attach[e.kind]) {
          const block = groups.get(attach[e.kind])?.get(keyOf(attach[e.kind], e))
          if (block) {
            block.related = [...(block.related || []), e]
          }
        } else if (p?.call_id && calls.has(p.call_id)) {
          // a plugin event about a tool call (e.g. sandbox-files.change): tool card modules get it
          const m = calls.get(p.call_id)
          if (m) {
            m.related = [...(m.related || []), e]
          }
        }
    }
  }
  // merged plugin blocks left holes where they used to be
  const msgs = out.filter((m): m is Msg => m !== null)
  // live (ephemeral) overlays
  for (const [callId, o] of Object.entries(live.progress || {})) {
    const m = calls.get(callId)
    if (m && m.status === 'running') {
      m.stdout = o.stdout
      m.stderr = o.stderr
    }
  }
  const draft = live.draft
  if (draft && !msgs.some((m) => m.role === 'assistant' && m.stream === draft.stream)) {
    msgs.push({
      id: `draft-${draft.stream}`,
      role: 'assistant',
      content: draft.content,
      ...(draft.reasoning ? { reasoning: draft.reasoning } : {}),
      draft: true,
    })
  }
  return msgs
}

/**
 * Token, timing and context figures for the stats line: the last reply with usage, and session totals.
 * Usage is OpenAI-shaped (`prompt_tokens`, `completion_tokens`); the llm plugin translates Claude's.
 *
 * Example: usageStats(events).last  // {in: 1200, out: 80, ttftMs: 700, totalMs: 4100, ctx: 1280, window: 32768}
 *
 * @param events  session log events
 */
export function usageStats(events: UiEvent[]): UsageStats {
  let last: LastUsage | null = null
  let totalIn = 0
  let totalOut = 0
  let replies = 0
  let totalCached = 0
  let cost = 0
  let unpriced = 0 // replies whose model has no price (cost is then a lower bound)
  for (const e of events) {
    const p: any = e.payload
    // side calls (summaries, plugins' llm.complete) cost money too, but are not "replies"
    if (e.kind === 'llm_call' && p?.response?.usage) {
      const c = costOf(p.request?.model, p.response.usage)
      c == null ? unpriced++ : (cost += c)
      continue
    }
    if (e.kind !== 'assistant' || !p?.usage) {
      continue
    }
    const u = p.usage
    const inp = u.prompt_tokens ?? u.input_tokens ?? 0
    const out = u.completion_tokens ?? u.output_tokens ?? 0
    totalIn += inp
    totalOut += out
    totalCached += u.prompt_tokens_details?.cached_tokens || 0
    replies++
    const c = costOf(p.model, u)
    c == null ? unpriced++ : (cost += c)
    const t = p.timing || {}
    const gen = t.server?.predicted_per_second
    last = {
      in: inp,
      out,
      cached: u.prompt_tokens_details?.cached_tokens || 0,
      cacheWrite: u.prompt_tokens_details?.cache_write_tokens || 0,
      ttftMs: t.ttftMs,
      totalMs: t.totalMs,
      // llama.cpp reports decode speed; otherwise estimate it from wall time after the first token
      tps:
        gen || (t.totalMs && out ? out / (Math.max(t.totalMs - (t.ttftMs || 0), 1) / 1000) : null),
      ctx: u.total_tokens ?? inp + out,
      window: p.context_window || null,
    }
  }
  return { last, totalIn, totalOut, totalCached, replies, cost, unpriced }
}

/**
 * Short time of a message: "14:05" today, "Mon 14:05" within a week, "3 Dec 14:05" this year,
 * "3 Dec 2025" before. Empty without a timestamp.
 *
 * @param ts  seconds since the epoch (log events' `ts`)
 */
export function msgTime(ts: number | undefined, now = new Date()): string {
  if (!ts) {
    return ''
  }
  const d = new Date(ts * 1000)
  const hm = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false })
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const days = Math.round((day(now) - day(d)) / 86400000)
  if (days === 0) {
    return hm
  }
  if (days > 0 && days < 7) {
    return `${d.toLocaleDateString(undefined, { weekday: 'short' })} ${hm}`
  }
  if (d.getFullYear() === now.getFullYear()) {
    return `${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} ${hm}`
  }
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
}
