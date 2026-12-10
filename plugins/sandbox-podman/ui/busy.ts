/**
 * Browser module for `sandbox-podman.busy` events (docs/UI_CONTRACT.md): a sandbox could not start
 * because the chats named hold every slot (plugins/slots). Each holder gets "Stop that sandbox",
 * which stops its container (files kept) and frees the slot, and a link to open that chat. Repeated
 * refusals in a chat merge into one card (`foldKey`).
 *
 * Example (what the user sees):
 *   ⏸ Sandbox not started: 1 sandbox at a time, in use by
 *     "Probing BERT"   [Stop that sandbox] [Open chat]
 *   (after the click) Stopped "Probing BERT". Run the command again.
 */
import type { Mounted, RendererCtx, UiEvent } from '../../../sdk/ui.ts'

/** Payload of a `sandbox-podman.busy` event. */
interface Busy {
  scope: 'user' | 'machine'
  limit: number
  holders: Array<{ session: string; title?: string }>
}

type Ctx = RendererCtx<Busy>

/** All refusals in a chat share one card (the newest one is shown). */
export const foldKey = (_event: UiEvent<Busy>) => 'sandbox-podman.busy'

/** Create an element with a cssText and children. */
function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  css: string,
  ...kids: Array<Node | string>
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag)
  el.style.cssText = css
  el.append(...kids)
  return el
}

const BTN =
  'border:1px solid var(--border,#ccc);background:none;border-radius:5px;padding:1px 7px;cursor:pointer;font-size:12px;margin-left:6px'

/**
 * Draw the card for the newest refusal.
 */
export function mount(host: HTMLElement, first: Ctx): Mounted<Ctx> {
  let ctx = first
  const box = h(
    'div',
    'font-size:13px;padding:6px 8px;border:1px solid var(--border,#ccc);border-radius:8px;margin:4px 0',
  )
  host.append(box)
  const done = new Set<string>() // holders stopped from this card

  /** One holder: its title, Stop that sandbox and Open chat. */
  const holderLine = (holder: { session: string; title?: string }) => {
    const name = `"${holder.title || holder.session}"`
    const line = h('div', 'margin-top:4px;display:flex;align-items:center;flex-wrap:wrap')
    if (done.has(holder.session)) {
      line.append(`Stopped ${name}. Run the command again.`)
      return line
    }
    const stop = h('button', BTN, 'Stop that sandbox')
    stop.className = 'sbx-stop'
    stop.title = 'Stop its container (its files are kept) and free the sandbox'
    /** Stop the holder's container (the existing release), then redraw. */
    stop.onclick = async () => {
      stop.disabled = true
      try {
        const r = await ctx.api.fetch(
          `/api/sandbox-podman/sessions/${encodeURIComponent(holder.session)}/release`,
          { method: 'POST' },
        )
        if (!r.ok) {
          throw new Error(`HTTP ${r.status}`)
        }
        done.add(holder.session)
      } catch (e) {
        stop.disabled = false
        stop.title = `Could not stop it: ${(e as Error).message}`
      }
      draw()
    }
    const open = h('button', BTN, 'Open chat')
    /** Switch to the holder's chat. */
    open.onclick = () => ctx.api.openChat(holder.session)
    line.append(h('span', 'font-weight:600', name), stop, open)
    return line
  }

  /** Redraw from the newest event. */
  const draw = () => {
    const p = ctx.event.payload
    box.replaceChildren()
    if (p.scope === 'machine') {
      box.append(`⏸ Sandbox not started: the machine's ${p.limit} sandboxes are all in use.`)
      return
    }
    const n = `${p.limit} sandbox${p.limit === 1 ? '' : 'es'} at a time`
    box.append(`⏸ Sandbox not started: ${n}, in use by`)
    for (const holder of p.holders || []) {
      box.append(holderLine(holder))
    }
  }

  draw()
  return {
    /** A newer refusal merged into this card. */
    update(next) {
      ctx = next
      draw()
    },
    /** Removed from the chat. */
    destroy() {
      box.remove()
    },
  }
}
