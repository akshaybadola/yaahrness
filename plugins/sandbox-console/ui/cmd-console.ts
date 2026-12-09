/**
 * `/console [inline|newtab]` (ui.command): a terminal in this chat's sandbox.
 *   inline  a drawer docked below the app (the app shrinks to make room). Ephemeral: closing
 *           it (✕) or leaving the page kills the terminal; the server also kills it when the
 *           heartbeat stops. One drawer at a time; it stays while you switch chats.
 *   newtab  the console page in a new tab, on this chat's sandbox.
 * A bare `/console` uses the plugin's `openIn` setting (Config → sandbox-console).
 * Without terminals (the sandbox offers exec only) inline falls back to the page.
 *
 * Example:
 *   /console inline
 */

import type { CommandCtx, CommandUi, Completion } from '../../../sdk/ui.ts'
import type { ConsoleApi, OpenTerminal } from './term-client.ts'

/* eslint-disable @typescript-eslint/no-explicit-any -- JSON replies of the plugin's own routes */

const BASE = '/api/sandbox-console'
const MODES = ['inline', 'newtab']

/** Suggestions for the argument: only those matching what is typed (Enter takes the first). */
export function complete({ argv }: CommandCtx): Completion[] {
  if (argv.length > 1) {
    return []
  }
  const typed = (argv[0] || '').toLowerCase()
  return [
    { value: 'inline', help: 'a small terminal below the chat' },
    { value: 'newtab', help: 'the console page in a new tab' },
  ].filter((c) => c.value.startsWith(typed))
}

/** Run the command. */
export async function run({ argv, api, ui }: CommandCtx): Promise<void> {
  const want = argv[0]
  if (want && !MODES.includes(want)) {
    throw new Error(`usage: /console [inline|newtab] (not "${want}")`)
  }
  /** JSON request to the plugin, throwing its error. */
  const call = async (route: string, body?: object, extra: RequestInit = {}): Promise<any> => {
    const r = await api.fetch(BASE + route, {
      ...extra,
      method: body ? 'POST' : 'GET',
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : null,
    })
    const j = await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }))
    if (!r.ok || j.ok === false) {
      throw new Error(j.error || `HTTP ${r.status}`)
    }
    return j
  }
  const info = await call('/info')
  const mode = want || info.openIn || 'newtab'
  /** Open the console page in a new tab, aimed at this chat. */
  const newtab = () => {
    const hash = api.session ? `#target=${encodeURIComponent(api.session)}` : ''
    window.open(`${BASE}/${hash}`, '_blank', 'noopener')
  }
  if (mode === 'newtab') {
    return newtab()
  }
  if (!api.session) {
    throw new Error("open a chat first: the terminal runs in that chat's sandbox")
  }
  if (info.method !== 'pty' || !info.xterm) {
    ui.notice(
      info.method !== 'pty'
        ? 'this sandbox has no terminals (exec only): opening the console page instead'
        : 'xterm.js is not installed in the harness (npm install): opening the console page instead',
    )
    return newtab()
  }
  await openDrawer({ call, target: api.session, session: info.session, ui })
}

/** The inline drawer. */
interface Drawer {
  target: string
  el: HTMLElement
  term: OpenTerminal | null
  close(): Promise<void>
}

/** The open drawer, if any (one per page). */
let drawer: Drawer | null = null

/**
 * Open (or focus) the inline drawer on `target`.
 */
async function openDrawer({
  call,
  target,
  session,
  ui,
}: {
  call: (route: string, body?: object, extra?: RequestInit) => Promise<any>
  target: string
  session: string
  ui: CommandUi
}): Promise<void> {
  if (drawer?.target === target) {
    return drawer.term?.focus()
  }
  if (drawer) {
    await drawer.close()
  }
  const { openTerminal } = (await import(
    /* @vite-ignore */ `${BASE}/term-client.js`
  )) as typeof import('./term-client.ts')
  let height = Number(safeGet('sbc-drawer-h')) || 260
  const root = document.getElementById('root')
  const el = document.createElement('div')
  el.className = 'sbc-drawer'
  el.style.cssText = [
    'position:fixed',
    'left:0',
    'right:0',
    'bottom:0',
    `height:${height}px`,
    'z-index:50',
    'display:flex',
    'flex-direction:column',
    'background:var(--panel, #1f1e1d)',
    'border-top:1px solid var(--border, #444)',
    'color:var(--text, #eee)',
    'font:12px system-ui, sans-serif',
  ].join(';')
  const grip = document.createElement('div')
  grip.title = 'drag to resize'
  grip.style.cssText = 'height:5px;cursor:ns-resize;flex:none;margin-top:-3px'
  const bar = document.createElement('div')
  bar.style.cssText = 'display:flex;gap:8px;align-items:center;padding:2px 8px;flex:none'
  const label = document.createElement('span')
  label.style.cssText =
    'flex:1;color:var(--muted, #999);overflow:hidden;white-space:nowrap;text-overflow:ellipsis'
  let name = target
  label.textContent = `⌨ sandbox of ${name}`
  call('/targets')
    .then((j) => {
      name =
        (j.result || []).find((x: { id: string; title?: string }) => x.id === target)?.title ||
        target
      label.textContent = `⌨ sandbox of ${name}`
    })
    .catch(() => {}) // ignore: the label keeps the id
  const toTab = button('↗', 'open the console page (this terminal closes)')
  const close = button('✕', 'close (kills the terminal)')
  bar.append(label, toTab, close)
  const host = document.createElement('div')
  host.style.cssText = 'flex:1;min-height:0;background:#111;padding:2px 4px'
  el.append(grip, bar, host)
  document.body.appendChild(el)
  const squeeze = () => root && (root.style.height = `calc(100% - ${height}px)`)
  squeeze()

  const d: Drawer = {
    target,
    el,
    term: null,
    close: async () => {},
  }
  drawer = d
  /** Leaving the page: kill the terminal (keepalive survives the unload). */
  const unload = () => {
    // leaving the page: kill the terminal (keepalive survives the unload)
    if (d.term) {
      call('/close', { term: d.term.term }, { keepalive: true }).catch(() => {})
    }
  }
  const onResize = () => d.term?.fit()
  /** Close the drawer: listeners off, page height back, terminal closed. */
  d.close = async () => {
    if (drawer === d) {
      drawer = null
    }
    window.removeEventListener('beforeunload', unload)
    window.removeEventListener('resize', onResize)
    if (root) {
      root.style.height = ''
    }
    el.remove()
    await d.term?.close()
  }
  close.onclick = () => d.close()
  /** Move the terminal to the console page in a new tab. */
  toTab.onclick = async () => {
    await d.close()
    window.open(`${BASE}/#target=${encodeURIComponent(target)}`, '_blank', 'noopener')
  }
  /** Drag the grip to resize the drawer. */
  grip.onpointerdown = (ev) => {
    ev.preventDefault()
    const y0 = ev.clientY
    const h0 = height
    /** Follow the pointer: new drawer height, page squeezed, terminal refitted. */
    const move = (e: PointerEvent) => {
      height = Math.max(120, Math.min(window.innerHeight - 120, h0 + (y0 - e.clientY)))
      el.style.height = `${height}px`
      squeeze()
      d.term?.fit()
    }
    /** Drag ended: stop following and remember the height. */
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      safeSet('sbc-drawer-h', String(height))
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }
  window.addEventListener('beforeunload', unload)
  window.addEventListener('resize', onResize)
  try {
    d.term = await openTerminal(host, {
      api: call as ConsoleApi,
      target,
      session,
      ephemeral: true,
      fontSize: 12,
      onError: (m) => ui.notice(`console: ${m}`),
      // the shell ended by itself (Ctrl-D, exit): the drawer goes too. Killed (code null:
      // sandbox restart, heartbeat lost) it stays, so you see what happened
      /** The shell ended by itself (Ctrl-D, exit): close the drawer; killed (code null): keep it. */
      onExit: (code) => {
        if (code !== null) {
          setTimeout(() => d.close(), 400)
          return
        }
        label.textContent = `⌨ sandbox of ${name} (terminal ended: ✕ to close)`
      },
    })
  } catch (e) {
    await d.close()
    throw e
  }
  if (drawer !== d) {
    return d.term.close() // closed while opening
  }
  d.term.focus()
}

/** A small header button. */
function button(text: string, title: string) {
  const b = document.createElement('button')
  b.textContent = text
  b.title = title
  b.style.cssText =
    'background:none;border:0;color:inherit;cursor:pointer;font:inherit;padding:2px 4px'
  return b
}

/** localStorage that may throw (private windows). */
function safeGet(k: string): string | null {
  try {
    return localStorage.getItem(k)
  } catch {
    return null
  }
}
/** localStorage.setItem that ignores a browser without storage. */
function safeSet(k: string, v: string): void {
  try {
    localStorage.setItem(k, v)
  } catch {
    // not kept
  }
}
