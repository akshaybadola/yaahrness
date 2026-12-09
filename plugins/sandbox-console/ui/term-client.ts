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

/* eslint-disable @typescript-eslint/no-explicit-any -- JSON replies of the plugin's own routes */

const BASE = '/api/sandbox-console'

/** The part of xterm.js used here (loaded as a script: globalThis.Terminal). */
interface XTerm {
  cols: number
  rows: number
  loadAddon(a: unknown): void
  open(el: HTMLElement): void
  write(data: string): void
  reset(): void
  focus(): void
  dispose(): void
  onData(fn: (d: string) => void): void
}
interface XtermGlobals {
  Terminal?: new (o: Record<string, unknown>) => XTerm
  FitAddon?: { FitAddon: new () => { fit(): void } }
}
const g = globalThis as unknown as XtermGlobals

/** JSON request to the plugin (route relative to /api/sandbox-console); throws on errors. */
export type ConsoleApi = (route: string, body?: object) => Promise<any>

/** Output chunk (ephemeral `sandbox-console.data`, or from /tail). */
interface Chunk {
  seq: number
  data: string
}

let loading: Promise<void> | null = null
/** Load xterm.js and the fit addon once (they set globalThis.Terminal / FitAddon). */
export function loadXterm(): Promise<void> {
  /** Load a script tag once; resolves when it ran. */
  const script = (src: string) =>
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
    if (!g.Terminal) {
      await script(`${BASE}/xterm.js`)
    }
    if (!g.FitAddon) {
      await script(`${BASE}/addon-fit.js`).catch(() => {}) // ignore: no fitting
    }
  })()
  return loading
}

/** What a terminal does with stream events. */
interface Handlers {
  onChunk(ch: Chunk): void
  resync(): Promise<void> | void
  onExit(code: number | null): void
}
const streams = new Map<string, { es: EventSource; terms: Map<string, Handlers> }>()
/** One SSE connection per console session, shared by its terminals; returns `unsubscribe`. */
function subscribe(session: string, term: string, handlers: Handlers): () => void {
  let s = streams.get(session)
  if (!s) {
    // since=max: no history replay, only live (ephemeral) events
    const es = new EventSource(`/api/sessions/${session}/stream?since=9007199254740991`)
    const fresh = { es, terms: new Map<string, Handlers>() }
    s = fresh
    es.addEventListener('ephemeral', (m) => {
      const e = JSON.parse((m as MessageEvent).data)
      const h = fresh.terms.get(e.data?.term)
      if (!h) {
        return
      }
      if (e.type === 'sandbox-console.data') {
        h.onChunk(e.data)
      }
      if (e.type === 'sandbox-console.exit') {
        h.onExit(e.data.code)
      }
    })
    /** (Re)connected: every terminal catches up on what it missed. */
    es.onopen = () => {
      for (const h of fresh.terms.values()) {
        void h.resync()
      }
    }
    streams.set(session, fresh)
  }
  const sub = s
  sub.terms.set(term, handlers)
  return () => {
    sub.terms.delete(term)
    if (!sub.terms.size) {
      sub.es.close()
      streams.delete(session)
    }
  }
}

/** An open terminal in the page. */
export interface OpenTerminal {
  term: string
  fit(): void
  focus(): void
  close(): Promise<void>
  dispose(): void
}

/**
 * Open a terminal in `host`.
 */
export async function openTerminal(
  host: HTMLElement,
  o: {
    api: ConsoleApi
    target: string
    session: string
    ephemeral?: boolean
    onError?: (msg: string) => void
    onExit?: (code: number | null) => void
    fontSize?: number
  },
): Promise<OpenTerminal> {
  await loadXterm()
  const onError = o.onError || (() => {})
  if (!g.Terminal) {
    throw new Error('xterm.js did not load')
  }
  const xt = new g.Terminal({
    cursorBlink: true,
    scrollback: 5000,
    fontSize: o.fontSize || 13,
    fontFamily: 'ui-monospace, monospace',
  })
  const fitter = g.FitAddon ? new g.FitAddon.FitAddon() : null
  if (fitter) {
    xt.loadAddon(fitter)
  }
  xt.open(host)
  if (fitter) {
    fitter.fit()
  }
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
  const term: string = r.result.term
  let last = 0 // last output seq written
  let inSeq = 0
  let pending = ''
  let inflight = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let busy = false
  let done = false
  let closed = false

  /** Send queued input: one request in flight, 64 KB chunks, seq-numbered. */
  async function pump() {
    timer = null
    if (inflight || !pending || closed) {
      return
    }
    inflight = true
    try {
      while (pending) {
        const data = pending.slice(0, 65536)
        pending = pending.slice(65536)
        inSeq += 1
        await o.api(`/terms/${term}/input`, { seq: inSeq, data })
      }
    } catch (e) {
      const msg = (e as Error).message
      if (/no such terminal|terminal has exited/.test(msg)) {
        // gone on the server (the kernel restarted, the shell died, it was reaped): stop sending
        // keys into nothing and say so, instead of one error per keystroke
        pending = ''
        h.onExit(null)
      }
      onError(msg)
    } finally {
      inflight = false
      if (pending) {
        void pump()
      }
    }
  }
  xt.onData((d) => {
    if (done) {
      return
    }
    pending += d
    timer ||= setTimeout(pump, 8) // batch keystrokes 5-10 ms
  })
  const h: Handlers = {
    /** A live chunk: write it when it is the next one, resync on a gap. */
    onChunk(ch) {
      if (ch.seq <= last) {
        return
      }
      if (ch.seq !== last + 1) {
        void h.resync()
        return
      }
      last = ch.seq
      xt.write(ch.data)
    },
    /** Fetch the output after the last chunk written (whole tail after a reset). */
    async resync() {
      if (busy || closed) {
        return
      }
      busy = true
      try {
        const t = await o.api(`/terms/${term}/tail?after=${last}`)
        if (t.reset) {
          xt.reset()
        }
        for (const ch of t.chunks) {
          if (t.reset || ch.seq > last) {
            xt.write(ch.data)
            last = ch.seq
          }
        }
        if (t.exited) {
          h.onExit(t.exited.code)
        }
      } catch (e) {
        onError((e as Error).message)
      } finally {
        busy = false
      }
    },
    /** Show the exit once and tell the caller. */
    onExit(code) {
      if (done) {
        return
      }
      done = true
      xt.write(`\r\n\x1b[2m[exited${code === null ? '' : ' ' + code}]\x1b[0m\r\n`)
      o.onExit?.(code)
    },
  }
  const unsubscribe = subscribe(o.session, term, h)
  const beat = o.ephemeral
    ? setInterval(() => o.api(`/terms/${term}/ping`, {}).catch(() => {}), 20_000)
    : null
  let rt: ReturnType<typeof setTimeout> | undefined
  /** Fit the terminal to its box and tell the kernel the new size. */
  const fit = () => {
    if (!fitter || closed) {
      return
    }
    fitter.fit()
    clearTimeout(rt)
    rt = setTimeout(
      () => o.api(`/terms/${term}/resize`, { cols: xt.cols, rows: xt.rows }).catch(() => {}),
      50,
    )
  }
  /** Stop everything once: heartbeat, timers, stream subscription, xterm. */
  const dispose = () => {
    if (closed) {
      return
    }
    closed = true
    if (beat) {
      clearInterval(beat)
    }
    clearTimeout(rt)
    unsubscribe()
    xt.dispose()
  }
  void h.resync()
  return {
    term,
    fit,
    focus: () => xt.focus(),
    /** Kill the terminal and remove it. */
    async close() {
      if (!done) {
        await o.api('/close', { term }).catch(() => {})
      }
      dispose()
    },
    dispose,
  }
}
