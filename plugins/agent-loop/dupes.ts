/**
 * Repeated reads: finds the earlier call that a new READ call repeats, so the loop can answer
 * "you already have this" instead of running it again (config `focus.duplicateReads`).
 *
 * Pure (events in, answer out). A call repeats an earlier one when it has the same tool, the
 * same arguments, the earlier call succeeded, and nothing that could change the answer ran in
 * between: any call of a tool that is not read-only counts as a change.
 *
 * Example:
 *   repeatOf(events, { id: 'c9', name: 'fs_read', args: { path: 'a.py' } },
 *     { names: new Set(['fs_read']), readOnly: () => true })
 *   // { seq: 41, callId: 'c3', hidden: false }
 */
import { MASK_MIN_CHARS } from './render.ts'
import type { Ev } from './render.ts'

/** The earlier call a new call repeats. */
export interface Repeat {
  /** seq of the assistant event that made it */
  seq: number
  callId: string
  /** its result is replaced by a stub in what the model sees */
  hidden: boolean
}

/**
 * Canonical text of tool arguments: JSON with sorted keys (a JSON string is parsed first), so
 * two calls that differ only in key order or spacing compare equal.
 *
 * Example: canon('{"b":1,"a":2}') === canon({ a: 2, b: 1 })   // true
 */
export function canon(x: unknown): string {
  let v = x
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v)
    } catch {
      return JSON.stringify(v)
    }
  }
  /** Copy with object keys in sorted order, recursively. */
  const sorted = (y: unknown): unknown =>
    Array.isArray(y)
      ? y.map(sorted)
      : y && typeof y === 'object'
        ? Object.fromEntries(
            Object.entries(y as Record<string, unknown>)
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .map(([key, val]) => [key, sorted(val)]),
          )
        : y
  return JSON.stringify(sorted(v) ?? null)
}

/**
 * The earlier call that `call` repeats, or null.
 *
 * `names` are the tools that are checked at all; `readOnly(name)` says whether a call of that
 * tool leaves the sandbox as it was (unknown tools are not read-only); events at or before
 * `from` (a summary covers them) are ignored; `maskUpto` is the hide mark (to say whether the
 * earlier result is shown or a stub). Failed and refused earlier calls never count.
 *
 * Example: repeatOf(events, call, { names, readOnly, from: -1, maskUpto: 80 })?.hidden
 */
export function repeatOf(
  events: readonly Ev[],
  call: { id: string; name: string; args?: unknown },
  opts: {
    names: ReadonlySet<string>
    readOnly: (name: string) => boolean
    from?: number
    maskUpto?: number
  },
): Repeat | null {
  if (!opts.names.has(call.name)) {
    return null
  }
  const want = canon(call.args)
  const results = new Map<string, { ok?: boolean; content?: unknown }>()
  for (const e of events) {
    if (e.kind === 'tool_result') {
      results.set(e.payload.call_id, e.payload)
    }
  }
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i] as Ev
    if (e.seq <= (opts.from ?? -1)) {
      break
    }
    if (e.kind !== 'assistant') {
      continue
    }
    const calls: Array<{ id: string; name: string; args?: unknown }> = e.payload.tool_calls || []
    for (let j = calls.length - 1; j >= 0; j -= 1) {
      const c = calls[j] as { id: string; name: string; args?: unknown }
      const r = results.get(c.id)
      if (c.id === call.id || !r) {
        continue // this call itself, or one of this step that has not run yet
      }
      if (c.name === call.name && canon(c.args) === want && r.ok !== false) {
        const hidden =
          e.seq <= (opts.maskUpto ?? -1) && String(r.content ?? '').length > MASK_MIN_CHARS
        return { seq: e.seq, callId: c.id, hidden }
      }
      if (!opts.readOnly(c.name)) {
        return null // something that may have changed the answer ran after the candidate
      }
    }
  }
  return null
}
