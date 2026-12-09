/**
 * Browser module for `notify` events: a notification as a compact card instead of a plain line.
 * Shows the level (colour and word), the title, who sent it (`source`), when, the text, the VM and
 * run it is about (`data.vm`, `data.run_id`, `data.rule`), and links to the chat it concerns: the
 * caller's chat (`payload.session`) and an incident chat (`data.incident`), unless it is the one
 * open. `ask_user` questions are drawn by question.js instead (ui-web skips them here).
 *
 * Example (what the user sees):
 *   ● CRITICAL  nan_loss: scorer_one:a9968e30   train-ops · 01:12:40
 *   metric train.loss is not finite at step 780
 *   vm scorer_one · run a9968e30          Open incident chat →
 */

import type { Mounted, RendererCtx, UiEvent } from '../../../sdk/ui.ts'

/* eslint-disable @typescript-eslint/no-explicit-any -- payload fields written by many plugins */

type Level = 'info' | 'warn' | 'critical'

/** Colour per level (works on light and dark themes). */
const COLOUR: Record<Level, string> = { info: '#5b8def', warn: '#d29922', critical: '#d6453d' }

/** What the card shows. */
export interface NoticeModel {
  level: Level
  title: string
  text: string
  source: string
  time: string
  about: string
  links: Array<{ label: string; session: string }>
}

/**
 * A time as "01:12:40", with the date when it is not today.
 */
export function when(ts: number | undefined): string {
  if (!ts) {
    return ''
  }
  const d = new Date(ts * 1000)
  const t = d.toLocaleTimeString([], { hour12: false })
  return d.toDateString() === new Date().toDateString() ? t : `${d.toISOString().slice(0, 10)} ${t}`
}

/**
 * The card's content for one notify event (no DOM): what to show and which chats to link.
 */
export function model(event: UiEvent | null | undefined, openSession?: string | null): NoticeModel {
  const p: any = event?.payload || {}
  const d: any = p.data || {}
  const level: Level = Object.hasOwn(COLOUR, p.level) ? p.level : 'info'
  const about = [
    d.vm ? `vm ${d.vm}` : '',
    d.run_id ? `run ${d.run_id}` : '',
    d.rule && !String(p.title || '').startsWith(d.rule) ? `rule ${d.rule}` : '',
  ]
    .filter(Boolean)
    .join(' · ')
  const links: NoticeModel['links'] = []
  const here = openSession || event?.session
  if (typeof d.incident === 'string' && d.incident && d.incident !== here) {
    links.push({ label: 'Open incident chat →', session: d.incident })
  }
  if (
    typeof p.session === 'string' &&
    p.session &&
    p.session !== here &&
    p.session !== d.incident
  ) {
    links.push({ label: 'Open chat →', session: p.session })
  }
  return {
    level,
    title: String(p.title || 'notification'),
    text: String(p.text || ''),
    source: String(p.source || (d.rule ? 'train-ops' : '')),
    time: when(event?.ts),
    about,
    links,
  }
}

/**
 * Draw the card.
 */
function draw(host: HTMLElement, ctx: Ctx) {
  const m = model(ctx.event, ctx.session)
  host.replaceChildren()
  const box = document.createElement('div')
  box.style.cssText =
    'border:1px solid rgba(127,127,127,.3);border-left:4px solid ' +
    COLOUR[m.level] +
    ';border-radius:8px;padding:6px 10px;font-size:13px;margin:2px 0'
  const head = document.createElement('div')
  head.style.cssText = 'display:flex;gap:8px;align-items:baseline;flex-wrap:wrap'
  const lvl = document.createElement('span')
  lvl.textContent = m.level.toUpperCase()
  lvl.style.cssText = `font-size:10px;font-weight:700;letter-spacing:.04em;color:${COLOUR[m.level]}`
  const title = document.createElement('span')
  title.textContent = m.title
  title.style.cssText = 'font-weight:600;flex:1;overflow-wrap:anywhere'
  const meta = document.createElement('span')
  meta.textContent = [m.source, m.time].filter(Boolean).join(' · ')
  meta.style.cssText = 'font-size:11px;opacity:.65;white-space:nowrap'
  head.append(lvl, title, meta)
  box.append(head)
  if (m.text) {
    const text = document.createElement('div')
    text.textContent = m.text
    text.style.cssText = 'margin-top:3px;white-space:pre-wrap;overflow-wrap:anywhere'
    box.append(text)
  }
  if (m.about || m.links.length) {
    const foot = document.createElement('div')
    foot.style.cssText =
      'display:flex;gap:10px;margin-top:4px;font-size:11px;opacity:.8;flex-wrap:wrap'
    const about = document.createElement('span')
    about.textContent = m.about
    about.style.flex = '1'
    foot.append(about)
    for (const l of m.links) {
      const a = document.createElement('a')
      a.href = '#'
      a.textContent = l.label
      a.addEventListener('click', (e) => {
        e.preventDefault()
        ctx.api?.openChat?.(l.session)
      })
      foot.append(a)
    }
    box.append(foot)
  }
  host.append(box)
}

type Ctx = RendererCtx

/**
 * Mount the renderer (docs/UI_CONTRACT.md).
 */
export function mount(host: HTMLElement, ctx: Ctx): Mounted<Ctx> {
  draw(host, ctx)
  return {
    /** Redraw for a newer context. */
    update(next: Ctx) {
      draw(host, next)
    },
    /** Remove the card. */
    destroy() {
      host.replaceChildren()
    },
  }
}
