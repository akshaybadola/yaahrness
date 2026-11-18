/**
 * Browser module contributed to the web UI for events of kind "x.egress" (docs/UI_CONTRACT.md).
 * It draws one line per proxy decision.
 *
 * Example (what the user sees):
 *   🌐 allowed pypi.org:443
 *   ⛔ blocked example.org:443 (not on the allowlist)
 */

/**
 * Create the DOM for one event.
 *
 * @param {HTMLElement} host  element to render into
 * @param {{event: {payload: {verdict: string, host: string, port: number, reason?: string}}}} ctx
 * @returns {{update: Function, destroy: Function}}
 */
export function mount(host, ctx) {
  const line = document.createElement('div')
  line.style.cssText = 'font:12px/1.4 ui-monospace,monospace;color:var(--muted,#888);padding:2px 0'
  host.appendChild(line)

  /** Show the decision text for the given context. */
  const render = (c) => {
    const p = c.event.payload
    const verdict = p.verdict === 'allow' ? '🌐 allowed' : '⛔ blocked'
    const reason = p.reason ? ` (${p.reason})` : ''
    line.textContent = `${verdict} ${p.host}:${p.port}${reason}`
  }

  render(ctx)
  return {
    /** Called when the event changes. */
    update: render,
    /** Called when the event is removed from the UI. */
    destroy() {
      line.remove()
    },
  }
}
