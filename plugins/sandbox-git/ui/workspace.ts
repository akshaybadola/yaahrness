/**
 * Chat line for `sandbox-git.workspace`: the repos a picked workspace imported, and any that failed.
 *
 * Example (what the user sees):
 *   ⤵ workspace lm-scorer: imported lm_scorer, utils; failed code:old (no such branch)
 */
import type { Mounted, RendererCtx } from '../../../sdk/ui.ts'
import { h, MONO } from './dom.ts'

/** `sandbox-git.workspace` payload. */
interface Done {
  workspace: string
  imported: string[]
  failed: Array<{ repo: string; error: string }>
}

type Ctx = RendererCtx<Done>

/** Mount the line. */
export function mount(host: HTMLElement, ctx: Ctx): Mounted<Ctx> {
  const line = h('div', { style: `${MONO};color:var(--muted,#888);padding:2px 0` })
  host.append(line)
  /** Draw the line. */
  const render = (c: Ctx) => {
    const p = c.event.payload
    const bad = p.failed.map((f) => `${f.repo} (${f.error})`).join('; ')
    line.textContent =
      `⤵ workspace ${p.workspace}: ` +
      [p.imported.length ? `imported ${p.imported.join(', ')}` : '', bad ? `failed ${bad}` : '']
        .filter(Boolean)
        .join('; ')
  }
  render(ctx)
  return { update: render, destroy: () => line.remove() }
}
