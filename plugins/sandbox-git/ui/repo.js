/**
 * Chat line for `sandbox-git.repo`: a host repo branch was imported (or updated) into the workspace.
 *
 * Example (what the user sees):
 *   ⤵ imported src:proj (main, last 50 commits) as ./proj — 3f2a1c9 c3
 */
import { h, MONO } from './dom.js'

/**
 * Mount the line.
 *
 * @param {HTMLElement} host
 * @param {{event: {payload: object}}} ctx
 */
export function mount(host, ctx) {
  const line = h('div', { style: `${MONO};color:var(--muted,#888);padding:2px 0` })
  host.append(line)
  /** Draw the line. */
  const render = (c) => {
    const p = c.event.payload
    line.textContent = p.update
      ? `⤵ fetched ${p.root}:${p.path} ${p.branch} into ./${p.name} (refs/remotes/host/${p.branch}) — ${p.tip}`
      : `⤵ imported ${p.root}:${p.path} (${p.branch}${p.depth ? `, last ${p.depth} commits` : ''}) as ./${p.name} — ${p.tip}`
  }
  render(ctx)
  return { update: render, destroy: () => line.remove() }
}
