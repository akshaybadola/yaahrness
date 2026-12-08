/**
 * Folds the session log (+ live ephemeral events) into the message list the UI renders.
 * The log is the only source of truth; this file never invents state.
 *
 * Example:
 *   fold([{ seq: 1, kind: 'user', payload: { text: 'hi' } }])
 *   // [ { id: 'e1', seq: 1, role: 'user', content: 'hi' } ]
 */
import { blobUrl } from './api.js'
import { costOf } from './pricing.js'

/**
 * Status of a tool message once its result arrived.
 *
 * @param {object} p  payload of the tool_result event
 * @returns {'cancelled'|'denied'|'interrupted'|'done'|'error'}
 */
function resultStatus(p) {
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
 * Turn events into UI messages.
 *
 * @param {object[]} events  persisted events of one session branch
 * @param {{progress?: object, draft?: object|null}} [live]  ephemeral state (tool output, streamed text)
 * @param {Set<string>|{renderers?: object, attach?: object}} [ext]  plugin renderers
 *   (extensions.js): kinds they draw, and kinds that attach to their blocks by `foldKey`. A plain
 *   Set of kinds also works (no grouping).
 * @returns {object[]} messages with role user | assistant | tool | banner | plugin
 */
export function fold(events, live = {}, ext = new Set()) {
  const out = []
  const calls = new Map()
  const renderers = ext instanceof Set ? {} : ext.renderers || {}
  const rendererKinds = ext instanceof Set ? ext : new Set(Object.keys(renderers))
  const attach = ext instanceof Set ? {} : ext.attach || {}
  const groups = new Map() // module -> Map(foldKey -> plugin block)
  /** The module's group key for an event (undefined: no grouping). */
  const keyOf = (mod, e) => {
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
  const at = new Map() // plugin block -> its index in out (for merges)
  const pluginBlock = (e) => {
    const r = renderers[e.kind]
    const mod = r?.mod
    const key = keyOf(mod, e)
    const prev = key !== undefined && r?.merge ? groups.get(mod)?.get(key) : undefined
    if (prev && prev.kind === e.kind) {
      out[at.get(prev)] = null // moved to the end below (holes removed before returning)
      at.set(prev, out.length)
      prev.event = e
      prev.seq = e.seq
      prev.related.push(e)
      out.push(prev)
      return
    }
    const block = { id: `e${e.seq}`, seq: e.seq, role: 'plugin', kind: e.kind, event: e }
    if (key !== undefined) {
      block.related = r?.merge ? [e] : []
      if (!groups.has(mod)) {
        groups.set(mod, new Map())
      }
      groups.get(mod).set(key, block)
    }
    at.set(block, out.length)
    out.push(block)
  }
  /** Image reference (data URL string or stored blob) -> URL. */
  const img = (x) => (typeof x === 'string' ? x : blobUrl(x))
  for (const e of events) {
    const p = e.payload
    switch (e.kind) {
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
        const m = {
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
        if (p.data?.qid && rendererKinds.has('notify.question')) {
          break // an ask_user question: its own card shows it
        }
        if (rendererKinds.has('notify')) {
          pluginBlock(e) // the notify plugin's card (level, time, source, links)
          break
        }
      // falls through
      case 'inject':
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
            block.related = [...block.related, e]
          }
        } else if (p?.call_id && calls.has(p.call_id)) {
          // a plugin event about a tool call (e.g. sandbox-files.change): tool card modules get it
          const m = calls.get(p.call_id)
          m.related = [...(m.related || []), e]
        }
    }
  }
  // merged plugin blocks left holes where they used to be
  if (out.includes(null)) {
    let j = 0
    for (const m of out) {
      if (m !== null) {
        out[j++] = m
      }
    }
    out.length = j
  }
  // live (ephemeral) overlays
  for (const [callId, o] of Object.entries(live.progress || {})) {
    const m = calls.get(callId)
    if (m && m.status === 'running') {
      m.stdout = o.stdout
      m.stderr = o.stderr
    }
  }
  if (live.draft && !out.some((m) => m.role === 'assistant' && m.stream === live.draft.stream)) {
    out.push({
      id: `draft-${live.draft.stream}`,
      role: 'assistant',
      content: live.draft.content,
      ...(live.draft.reasoning ? { reasoning: live.draft.reasoning } : {}),
      draft: true,
    })
  }
  return out
}

/**
 * Token, timing and context figures for the stats line: the last reply with usage, and session totals.
 * Usage is OpenAI-shaped (`prompt_tokens`, `completion_tokens`); the llm plugin translates Claude's.
 *
 * Example: usageStats(events).last  // {in: 1200, out: 80, ttftMs: 700, totalMs: 4100, ctx: 1280, window: 32768}
 *
 * @param {object[]} events  session log events
 * @returns {{last: object|null, totalIn: number, totalOut: number, totalCached: number,
 *   replies: number, cost: number, unpriced: number}}
 */
export function usageStats(events) {
  let last = null
  let totalIn = 0
  let totalOut = 0
  let replies = 0
  let totalCached = 0
  let cost = 0
  let unpriced = 0 // replies whose model has no price (cost is then a lower bound)
  for (const e of events) {
    const p = e.payload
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
 * @param {number} ts  seconds since the epoch (log events' `ts`)
 * @param {Date} [now]
 * @returns {string}
 */
export function msgTime(ts, now = new Date()) {
  if (!ts) {
    return ''
  }
  const d = new Date(ts * 1000)
  const hm = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false })
  const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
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
