/**
 * Turn a session log into a trajectory: one step per meaningful event (model call, reply, tool call
 * with its approval and result, wake, plugin model call, summary, plugin event), each with timing,
 * tokens and a short title, plus totals. Pure function of the events (no kernel access).
 *
 * Example:
 *   const t = trajectory(session.readAll())
 *   t.stats   // {modelCalls: 3, tokens: {prompt: 5120, completion: 410}, tools: {run_code: 2}, ...}
 *   t.steps[0] // {seq: 3, ts, type: 'model', title: 'gpt-x (tools on)', ...}
 */

/* eslint-disable @typescript-eslint/no-explicit-any -- event payloads: the log's JSON */

/** An event as the trajectory reads it. */
export interface TEvent {
  seq: number
  ts: number
  kind: string
  actor?: string
  payload?: any
}

/** One step of a trajectory (fields depend on `type`). */
export type Step = Record<string, any> & { seq: number; ts: number; type: string; title: string }

export interface Stats {
  events: number
  modelCalls: number
  pluginModelCalls: number
  tokens: { prompt: number; completion: number; cached: number }
  tools: Record<string, number>
  toolErrors: number
  denied: number
  approvals: { asked: number; granted: number; refused: number }
  wakes: number
  durationS: number
  models: Record<string, number>
}

/** Payload kinds that are plumbing, not steps. */
const HIDDEN = new Set(['session', 'tools', 'system', 'meta'])

/** First line of a text, shortened. */
export const brief = (text: unknown, n = 120): string => {
  const line = String(text ?? '')
    .trim()
    .split('\n')[0] as string
  return line.length > n ? `${line.slice(0, n - 1)}…` : line
}

/** Sum the numeric token fields of a usage object into {prompt, completion, cached}. */
function addUsage(acc: Stats['tokens'], u: any): Stats['tokens'] {
  if (!u) {
    return acc
  }
  acc.prompt += Number(u.prompt_tokens || u.input_tokens || 0)
  acc.completion += Number(u.completion_tokens || u.output_tokens || 0)
  acc.cached += Number(u.prompt_tokens_details?.cached_tokens || 0)
  return acc
}

/**
 * Build the trajectory of a list of events.
 */
export function trajectory(events: readonly TEvent[]): { steps: Step[]; stats: Stats } {
  const steps: Step[] = []
  const calls = new Map<string, Step>() // call_id -> step
  const stats: Stats = {
    events: events.length,
    modelCalls: 0,
    pluginModelCalls: 0,
    tokens: { prompt: 0, completion: 0, cached: 0 },
    tools: {},
    toolErrors: 0,
    denied: 0,
    approvals: { asked: 0, granted: 0, refused: 0 },
    wakes: 0,
    durationS: 0,
    models: {},
  }
  // counted in Maps (keys are names from the log: "__proto__" must stay a plain key), turned into
  // objects at the end with Object.fromEntries, which defines own properties
  const tools = new Map<string, number>()
  const models = new Map<string, number>()
  /** Count one more `key` in the map. */
  const inc = (m: Map<string, number>, key: unknown) =>
    m.set(String(key), (m.get(String(key)) || 0) + 1)
  let lastRequest: Step | null = null
  for (const e of events) {
    const p = e.payload || {}
    if (HIDDEN.has(e.kind)) {
      continue
    }
    const base = { seq: e.seq, ts: e.ts, actor: e.actor, kind: e.kind }
    if (e.kind === 'request') {
      stats.modelCalls++
      inc(models, p.model || p.provider || '?')
      lastRequest = {
        ...base,
        type: 'model',
        title: `${p.model || p.provider || 'model'}${p.tools ? ' (tools)' : ''}`,
        detail: p,
        replay: e.seq,
      }
      steps.push(lastRequest)
    } else if (e.kind === 'assistant') {
      addUsage(stats.tokens, p.usage)
      const names = (p.tool_calls || []).map((c: any) => c.name)
      const step: Step = {
        ...base,
        type: p.error ? 'error' : 'reply',
        title: p.error
          ? `model error: ${brief(p.error)}`
          : brief(p.text) || (names.length ? `calls ${names.join(', ')}` : '(empty)'),
        detail: p,
        usage: p.usage || null,
      }
      if (lastRequest) {
        step.latencyS = Math.max(0, e.ts - lastRequest.ts)
        lastRequest.usage = p.usage || null
        lastRequest = null
      }
      steps.push(step)
    } else if (e.kind === 'tool_call') {
      inc(tools, p.name)
      const step: Step = {
        ...base,
        type: 'tool',
        title: `${p.name}`,
        tier: p.tier,
        args: p.args ?? p.args_raw,
        status: 'running',
      }
      calls.set(p.call_id, step)
      steps.push(step)
    } else if (e.kind === 'approval_request') {
      stats.approvals.asked++
      const step = calls.get(p.call_id)
      if (step) {
        step.approval = { asked: e.seq, reason: p.reason }
      }
    } else if (e.kind === 'approval') {
      stats.approvals[p.granted ? 'granted' : 'refused']++
      const step = calls.get(p.call_id)
      if (step) {
        step.approval = {
          ...(step.approval || {}),
          granted: p.granted,
          by: p.by,
          reason: p.reason || step.approval?.reason,
        }
      }
    } else if (e.kind === 'tool_result') {
      const step = calls.get(p.call_id)
      const status = p.denied
        ? 'denied'
        : p.aborted
          ? 'aborted'
          : p.interrupted
            ? 'interrupted'
            : p.ok
              ? 'ok'
              : 'error'
      if (status === 'denied') {
        stats.denied++
      } else if (status !== 'ok') {
        stats.toolErrors++
      }
      if (step) {
        Object.assign(step, {
          status,
          result: p.content,
          data: p.data,
          durationMs: p.duration_ms,
          resultSeq: e.seq,
        })
      } else {
        steps.push({ ...base, type: 'tool', title: '(result)', status, result: p.content })
      }
    } else if (e.kind === 'inject') {
      stats.wakes++
      steps.push({
        ...base,
        type: 'wake',
        title: `[${p.source || '?'}${p.event ? ':' + p.event : ''}] ${brief(p.text)}`,
        untrusted: Boolean(p.untrusted),
        detail: p,
      })
    } else if (e.kind === 'llm_call') {
      stats.pluginModelCalls++
      addUsage(stats.tokens, p.response?.usage)
      steps.push({
        ...base,
        type: p.error ? 'error' : 'plugin-model',
        title: `${e.actor}: ${p.purpose || 'model call'}${p.error ? ' failed' : ''}`,
        detail: p,
        usage: p.response?.usage || null,
      })
    } else if (e.kind === 'summary') {
      const range = p.v >= 2 ? `events #${(p.from ?? -1) + 1}–#${p.upto}` : `events ≤ ${p.upto}`
      const tags = [
        p.merged ? `merged ${p.merged.length}` : '',
        p.chunk ? `part ${p.chunk.i}/${p.chunk.n}` : '',
        p.pin?.length ? `request #${p.pin[0]} pinned` : '',
        p.goal
          ? `goal ${p.goal.lines?.length ?? 0} line(s)${p.goal.carried ? ', carried' : ''}`
          : '',
      ].filter(Boolean)
      steps.push({
        ...base,
        type: 'summary',
        title: `summary of ${range}${tags.length ? ` (${tags.join(', ')})` : ''}`,
        detail: p,
      })
    } else if (e.kind === 'agent-loop.compaction') {
      // one line per compaction: why it ran, how much it saved, what was kept
      const k = p.keptMessages != null ? `, kept ${p.keptMessages} messages` : ''
      const t = p.before != null ? `, ≈${p.before} → ${p.after} tokens` : ''
      steps.push({
        ...base,
        type: 'summary',
        title: `compaction (${p.trigger}) of events #${p.range?.from ?? '?'}–#${p.range?.upto ?? '?'}${k}${t}`,
        detail: p,
      })
    } else if (e.kind === 'user') {
      steps.push({ ...base, type: 'user', title: brief(p.text) || '(images)', detail: p })
    } else if (e.kind === 'error') {
      steps.push({ ...base, type: 'error', title: brief(p.message), detail: p })
    } else {
      steps.push({
        ...base,
        type: 'event',
        title: `${e.kind}${p.text || p.title ? ': ' + brief(p.text || p.title) : ''}`,
        detail: p,
      })
    }
  }
  if (events.length > 1) {
    stats.durationS = Math.max(0, (events.at(-1) as TEvent).ts - (events[0] as TEvent).ts)
  }
  stats.tools = Object.fromEntries(tools)
  stats.models = Object.fromEntries(models)
  return { steps, stats }
}
