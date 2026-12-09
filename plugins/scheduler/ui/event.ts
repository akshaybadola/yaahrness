/**
 * Renderer for `scheduler.*` events: one muted line in the chat saying what a job did and why
 * (created, fired, failed, skipped, removed, paused, resumed).
 *
 * Example:
 *   k.contribute('ui.renderer', { kind: 'scheduler.fired', module: 'event.ts' })
 *   // ⏰ j-1a2b3c4d run 3 (2h 5m late, catching up)
 */
import type { Mounted, RendererCtx, UiEvent } from '../../../sdk/ui.ts'

/** Seconds or ms as a short duration. */
const dur = (ms: number) => {
  const m = Math.round(ms / 60000)
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ''}`
}

/** The line for one event. */
export function text(kind: string, p: any) {
  const id = p.id
  switch (kind) {
    case 'scheduler.created':
      return `scheduled ${id}: ${p.schedule}, next ${p.upcoming?.[0] || p.next_text}${p.created_by === 'agent' ? ' (by the agent)' : ''}${p.warnings?.length ? `. ${p.warnings.join('; ')}` : ''}`
    case 'scheduler.fired':
      return `${id} run ${p.run}${p.manual ? ' (run now)' : ''}${p.catchup ? ` (${dur(p.late_ms)} late, catching up)` : ''}${p.missed ? `, ${p.missed} earlier run(s) missed` : ''}`
    case 'scheduler.failed':
      return `${id} run ${p.run} failed: ${p.reason}`
    case 'scheduler.skipped':
      return `${id} skipped${p.missed > 1 ? ` ${p.missed} runs` : ''}: ${p.reason}`
    case 'scheduler.removed':
      return `${id} removed: ${p.reason}${p.by !== 'scheduler' ? ` (by ${p.by})` : ''} after ${p.runs} run(s)`
    case 'scheduler.paused':
      return `${id} paused: ${p.reason}`
    case 'scheduler.resumed':
      return `${id} resumed: ${p.reason}${p.skipped ? `; ${p.skipped} run(s) in between skipped` : ''}`
    default:
      return `${kind} ${id || ''}`
  }
}

/** Draw the line. */
export function mount(host: HTMLElement, { event }: RendererCtx): Mounted<RendererCtx> {
  const div = document.createElement('div')
  div.style.cssText = 'font-size:12px;opacity:.75;padding:2px 0'
  /** Fill in the text. */
  const draw = (ev: UiEvent) => {
    div.textContent = `⏰ ${text(ev.kind, ev.payload || {})}`
    div.title = JSON.stringify(ev.payload, null, 1)
  }
  draw(event)
  host.appendChild(div)
  return { update: (ctx) => draw(ctx.event), destroy: () => div.remove() }
}
