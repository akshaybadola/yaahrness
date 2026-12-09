/**
 * Chat line for `sandbox-git.repo`: a host repo branch was imported (or updated) into the workspace.
 *
 * Example (what the user sees):
 *   ⤵ imported src:proj (main, last 50 commits) as ./proj — 3f2a1c9 c3
 */
import type { Mounted, RendererCtx } from '../../../sdk/ui.ts'
import { h, MONO } from './dom.ts'

/** `sandbox-git.repo` payload. */
interface Repo {
  name: string
  root: string
  path: string
  branch: string
  depth?: number
  update?: boolean
  tip?: string
}

type Ctx = RendererCtx<Repo>

/**
 * Mount the line.
 */
export function mount(host: HTMLElement, ctx: Ctx): Mounted<Ctx> {
  const line = h('div', { style: `${MONO};color:var(--muted,#888);padding:2px 0` })
  host.append(line)
  /** Draw the line. */
  const render = (c: Ctx) => {
    const p = c.event.payload
    line.textContent = p.update
      ? `⤵ fetched ${p.root}:${p.path} ${p.branch} into ./${p.name} (refs/remotes/host/${p.branch}) — ${p.tip}`
      : `⤵ imported ${p.root}:${p.path} (${p.branch}${p.depth ? `, last ${p.depth} commits` : ''}) as ./${p.name} — ${p.tip}`
  }
  render(ctx)
  return { update: render, destroy: () => line.remove() }
}
