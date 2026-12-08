/**
 * Browser side of a sandbox-console terminal, shared by the console page and the inline drawer
 * (`/console inline`): loads xterm.js from the plugin, opens a terminal through POST /open, sends
 * keystrokes in seq-numbered batches (8 ms, one request in flight, 64 KB chunks), writes output
 * from the console session's SSE stream and catches up with GET /terms/:id/tail after gaps and
 * reconnects. `ephemeral` terminals send a heartbeat; the server kills them when it stops.
 *
 * Example:
 *   import { openTerminal } from '/api/sandbox-console/term-client.js'
 *   const t = await openTerminal(host, { api, target: chatId, session: consoleSessionId, ephemeral: true })
 *   t.fit(); ...; await t.close()
 */

const BASE = '/api/sandbox-console'

/** Load xterm.js and the fit addon once (they set globalThis.Terminal / FitAddon). */
let loading = null
export function loadXterm() {
  const script = (src) =>
    new Promise((ok, fail) => {
      const s = document.createElement('script')
      s.src = src
      s.onload = ok
      s.onerror = () => fail(new Error(`could not load ${src} (npm install in the harness folder)`))
      document.head.appendChild(s)
    })
  if (!document.querySelector(`link[href="${BASE}/xterm.css"]`)) {
    const l = document.createElement('link')
    l.rel = 'stylesheet'
    l.href = `${BASE}/xterm.css`
    document.head.appendChild(l)
  }
  loading ||= (async () => {
    if (!globalThis.Terminal) await script(`${BASE}/xterm.js`)
    if (!globalThis.FitAddon) await script(`${BASE}/addon-fit.js`).catch(() => {})
  })()
  return loading
}

/** One SSE connection per console session, shared by its terminals. */
const streams = new Map() // session -> {es, terms: Map}
function subscribe(session, term, handlers) {
  let s = streams.get(session)
  if (!s) {
    // since=max: no history replay, only live (ephemeral) events
    const es = new EventSource(`/api/sessions/${session}/stream?since=9007199254740991`)
    s = { es, terms: new Map() }
    es.addEventListener('ephemeral', (m) => {
      const e = JSON.parse(m.data)
      const h = s.terms.get(e.data?.term)
      if (!h) return
      if (e.type === 'sandbox-console.data') h.onChunk(e.data)
      if (e.type === 'sandbox-console.exit') h.onExit(e.data.code)
    })
    es.onopen = () => {
      for (const h of s.terms.values()) h.resync()
    }
    streams.set(session, s)
  }
  s.terms.set(term, handlers)
  return () => {
    s.terms.delete(term)
    if (!s.terms.size) {
      s.es.close()
      streams.delete(session)
    }
  }
}

/**
 * Open a terminal in `host`.
 *
 * @param {HTMLElement} host
 * @param {{api: (route: string, body?: object) => Promise<object>, target: string, session: string,
 *          ephemeral?: boolean, onError?: (msg: string) => void, onExit?: (code: number|null) => void,
 *          fontSize?: number}} o
 *   `api`: JSON request to the plugin (route relative to /api/sandbox-console), throws on errors
 * @returns {Promise<{term: string, fit: () => void, focus: () => void, close: () => Promise<void>,
 *          dispose: () => void}>}
 */
export async function openTerminal(host, o) {
  await loadXterm()
  const onError = o.onError || (() => {})
  const xt = new globalThis.Terminal({
    cursorBlink: true,
    scrollback: 5000,
    fontSize: o.fontSize || 13,
    fontFamily: 'ui-monospace, monospace',
  })
  const fitter = globalThis.FitAddon ? new globalThis.FitAddon.FitAddon() : null
  if (fitter) xt.loadAddon(fitter)
  xt.open(host)
  if (fitter) fitter.fit()
  // the chat goes in the URL: that is what lets the plugin reach it (docs/SECURITY.md)
  const r = await o.api(`/open?target=${encodeURIComponent(o.target)}`, {
    target: o.target,
    mode: 'pty',
    cols: xt.cols,
    rows: xt.rows,
    ...(o.ephemeral ? { ephemeral: true } : {}),
  })
  if (!r.ok) {
    xt.dispose()
    throw new Error(r.error || 'could not open a terminal')
  }
  const term = r.result.term
  let last = 0 // last output seq written
  let inSeq = 0
  let pending = ''
  let inflight = false
  let timer = null
  let busy = false
  let done = false
  let closed = false

  /** Send queued input: one request in flight, 64 KB chunks, seq-numbered. */
  async function pump() {
    timer = null
    if (inflight || !pending || closed) return
    inflight = true
    try {
      while (pending) {
        const data = pending.slice(0, 65536)
        pending = pending.slice(65536)
        inSeq += 1
        await o.api(`/terms/${term}/input`, { seq: inSeq, data })
      }
    } catch (e) {
      if (/no such terminal|terminal has exited/.test(e.message)) {
        // gone on the server (the kernel restarted, the shell died, it was reaped): stop sending
        // keys into nothing and say so, instead of one error per keystroke
        pending = ''
        h.onExit(null)
      }
      onError(e.message)
    } finally {
      inflight = false
      if (pending) pump()
    }
  }
  xt.onData((d) => {
    if (done) return
    pending += d
    timer ||= setTimeout(pump, 8) // batch keystrokes 5-10 ms
  })
  const h = {
    onChunk(ch) {
      if (ch.seq <= last) return
      if (ch.seq !== last + 1) return h.resync()
      last = ch.seq
      xt.write(ch.data)
    },
    async resync() {
      if (busy || closed) return
      busy = true
      try {
        const t = await o.api(`/terms/${term}/tail?after=${last}`)
        if (t.reset) xt.reset()
        for (const ch of t.chunks) {
          if (t.reset || ch.seq > last) {
            xt.write(ch.data)
            last = ch.seq
          }
        }
        if (t.exited) h.onExit(t.exited.code)
      } catch (e) {
        onError(e.message)
      } finally {
        busy = false
      }
    },
    onExit(code) {
      if (done) return
      done = true
      xt.write(`\r\n\x1b[2m[exited${code === null ? '' : ' ' + code}]\x1b[0m\r\n`)
      o.onExit?.(code)
    },
  }
  const unsubscribe = subscribe(o.session, term, h)
  const beat = o.ephemeral
    ? setInterval(() => o.api(`/terms/${term}/ping`, {}).catch(() => {}), 20_000)
    : null
  let rt = null
  const fit = () => {
    if (!fitter || closed) return
    fitter.fit()
    clearTimeout(rt)
    rt = setTimeout(
      () => o.api(`/terms/${term}/resize`, { cols: xt.cols, rows: xt.rows }).catch(() => {}),
      50,
    )
  }
  const dispose = () => {
    if (closed) return
    closed = true
    clearInterval(beat)
    clearTimeout(rt)
    unsubscribe()
    xt.dispose()
  }
  h.resync()
  return {
    term,
    fit,
    focus: () => xt.focus(),
    /** Kill the terminal and remove it. */
    async close() {
      if (!done) await o.api('/close', { term }).catch(() => {})
      dispose()
    },
    dispose,
  }
}
