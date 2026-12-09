/**
 * Scratchpad panel (ui.panel): a text area whose selection (or whole text) goes into the message
 * box with "Attach to message" — via `ctx.api.composer.attach`, with a `meta` entry recording where
 * it came from. Text is kept per chat in this browser (localStorage).
 *
 * Example (what the user sees):
 *   [ notes…                       ]
 *   [Attach to message]  2 lines selected
 */

import type { MountFn, PanelCtx } from '../../../../sdk/ui.ts'

/**
 * Mount the panel.
 *
 * @param host  the panel's element
 * @param first  the open chat and the host API
 */
export const mount: MountFn<PanelCtx> = (host, first) => {
  let ctx = first
  const root = document.createElement('div')
  root.style.cssText =
    'display:flex;flex-direction:column;gap:8px;padding:10px;height:100%;box-sizing:border-box'
  const area = document.createElement('textarea')
  area.className = 'scratch-text'
  area.placeholder = 'Notes… select some and attach them to your next message'
  area.style.cssText =
    'flex:1;min-height:200px;font:13px/1.5 ui-monospace,monospace;padding:8px;border:1px solid var(--border);border-radius:8px;background:var(--bg);color:inherit'
  const bar = document.createElement('div')
  const button = document.createElement('button')
  button.className = 'primary scratch-attach'
  button.textContent = 'Attach to message'
  const info = document.createElement('span')
  info.style.cssText = `margin-left:8px;color:${ctx.api.theme('muted') || '#888'};font-size:12px`
  bar.append(button, info)
  root.append(area, bar)
  host.appendChild(root)

  /** Storage key of the open chat's notes. */
  const key = (c: PanelCtx) => `scratchpad.${c.session || 'none'}`
  /** Load the open chat's notes. */
  const load = (c: PanelCtx) => {
    try {
      area.value = localStorage.getItem(key(c)) || ''
    } catch {
      area.value = ''
    }
  }
  area.addEventListener('input', () => {
    try {
      localStorage.setItem(key(ctx), area.value)
    } catch {
      // storage unavailable: notes live only while the panel is open
    }
  })
  /** Show how much would be attached. */
  const describe = () => {
    const sel = area.value.slice(area.selectionStart, area.selectionEnd)
    const n = (sel || area.value).split('\n').filter(Boolean).length
    info.textContent = sel ? `${n} line(s) selected` : `${n} line(s)`
  }
  area.addEventListener('select', describe)
  area.addEventListener('input', describe)
  area.addEventListener('keyup', describe)
  button.addEventListener('click', () => {
    const sel = area.value.slice(area.selectionStart, area.selectionEnd)
    const text = (sel || area.value).trim()
    if (!text) {
      return
    }
    ctx.api.composer.attach({
      text: text
        .split('\n')
        .map((l) => `> ${l}`)
        .join('\n'),
      meta: [{ kind: 'scratchpad', cite: 'scratchpad', chars: text.length }],
    })
  })

  load(ctx)
  describe()
  return {
    /** The chat changed: show its notes. */
    update(c) {
      const changed = c.session !== ctx.session
      ctx = c
      if (changed) {
        load(c)
        describe()
      }
    },
    /** Panel closed. */
    destroy() {
      root.remove()
    },
  }
}
