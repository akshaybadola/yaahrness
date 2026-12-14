/**
 * Renderer for `tasks.event`: one muted line in the chat saying what happened to a task (the
 * agent's report, a verdict with the measured value, a retry and why, the end of the plan).
 *
 * Example:
 *   k.contribute('ui.renderer', { kind: 'tasks.event', module: 'event.ts' })
 *   // ☑ t1 pass, measured 0.74
 */
import type { Mounted, RendererCtx, UiEvent } from '../../../sdk/ui.ts'

/** The line for one event payload. */
export function text(p: any): string {
  if (p.verdict) {
    const v = p.verdict
    return `${p.task} ${v.error ? `could not be checked: ${v.error}` : `${v.pass ? 'pass' : 'fail'}, measured ${JSON.stringify(v.value)}`}`
  }
  if (p.retry) {
    return `${p.task} retried once: ${p.reason}${p.rewound ? ' (earlier work hidden from the model)' : p.notRewound ? ` (not hidden: ${p.notRewound})` : ''}`
  }
  if (p.plan) {
    return `plan ${p.plan}${p.why ? `: ${p.why}` : ''}`
  }
  return `${p.task} ${p.status}${p.why ? ` (${p.why})` : ''}${p.reason ? `: ${p.reason}` : ''}${p.note ? ` — ${String(p.note).slice(0, 120)}` : ''}`
}

/** Draw the line. */
export function mount(host: HTMLElement, { event }: RendererCtx): Mounted<RendererCtx> {
  const div = document.createElement('div')
  div.style.cssText = 'font-size:12px;opacity:.75;padding:2px 0'
  /** Fill in the text. */
  const draw = (ev: UiEvent) => {
    div.textContent = `☑ ${text(ev.payload || {})}`
    div.title = JSON.stringify(ev.payload, null, 1)
  }
  draw(event)
  host.appendChild(div)
  return {
    /** Redraw for an updated event. */
    update(c) {
      draw(c.event)
    },
    /** Nothing to release. */
    destroy() {},
  }
}
