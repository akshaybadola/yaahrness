// Browser module contributed to the web UI for events of kind "x.egress" (docs/UI_CONTRACT.md).
export function mount(host, ctx) {
  const line = document.createElement('div')
  line.style.cssText = 'font:12px/1.4 ui-monospace,monospace;color:var(--muted,#888);padding:2px 0'
  host.appendChild(line)
  const render = (c) => {
    const p = c.event.payload
    line.textContent = `${p.verdict === 'allow' ? '🌐 allowed' : '⛔ blocked'} ${p.host}:${p.port}${p.reason ? ` (${p.reason})` : ''}`
  }
  render(ctx)
  return { update: render, destroy() { line.remove() } }
}
