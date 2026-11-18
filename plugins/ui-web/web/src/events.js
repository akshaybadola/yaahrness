/**
 * Folds the session log (+ live ephemeral events) into the message list the UI renders.
 * The log is the only source of truth; this file never invents state.
 *
 * Example:
 *   fold([{ seq: 1, kind: 'user', payload: { text: 'hi' } }])
 *   // [ { id: 'e1', seq: 1, role: 'user', content: 'hi' } ]
 */
import { blobUrl } from './api.js'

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
 * @param {Set<string>} [rendererKinds]  event kinds a plugin renderer can display
 * @returns {object[]} messages with role user | assistant | tool | banner | plugin
 */
export function fold(events, live = {}, rendererKinds = new Set()) {
  const out = []
  const calls = new Map()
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
          content: p.text || '',
          ...(p.images?.length ? { images: p.images.map(img) } : {}),
        })
        break
      case 'assistant':
        out.push({
          id: `e${e.seq}`,
          seq: e.seq,
          role: 'assistant',
          content: p.text || '',
          stream: p.stream,
          ...(p.reasoning ? { reasoning: p.reasoning } : {}),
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
        }
        break
      }
      case 'approval': {
        const m = calls.get(p.call_id)
        if (m && p.granted) {
          m.status = 'running'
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
      case 'inject':
      case 'notify':
        out.push({
          id: `e${e.seq}`,
          seq: e.seq,
          role: 'banner',
          content: p.text || `${p.source || ''} ${p.event || ''}`.trim() || p.message || '',
        })
        break
      case 'error':
        out.push({ id: `e${e.seq}`, seq: e.seq, role: 'assistant', content: '', error: p.message })
        break
      case 'system':
      case 'meta':
      case 'session':
      case 'thinking':
      case 'note':
        break
      default:
        if (rendererKinds.has(e.kind)) {
          out.push({ id: `e${e.seq}`, seq: e.seq, role: 'plugin', kind: e.kind, event: e })
        }
    }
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
