/**
 * One interactive terminal (sandbox contract `pty`) as the console keeps it: output coalesced and
 * rate-capped into ephemeral events with a sequence number, a ring buffer for SSE reconnects,
 * ordered input from POST batches, and the audit trail (`console_input`, `console_output`).
 *
 * Example:
 *   const t = new Term({ id, target, handle, cfg, emit: (type, data) => k.events.emit(s, type, data),
 *                        log: (kind, payload) => k.log.append(s, kind, payload) })
 *   t.input(1, 'ls\r'); t.resize(120, 40); t.tail(0)  // {reset, chunks: [{seq, data}]}
 */

/** CSI, OSC, DCS/PM/APC strings, two-byte escapes, then other C0 controls but \n and \t. */
const ANSI_RE =
  // eslint-disable-next-line no-control-regex
  /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[PX^_][^\x1b]*\x1b\\|\x1b[@-Z\\-_]|\x1b.|[\x00-\x08\x0b-\x1f\x7f]/g
/** Entering / leaving the alternate screen (vim, less, htop, tmux). */
// eslint-disable-next-line no-control-regex
const ALT_RE = /\x1b\[\?(?:1049|1047|47)([hl])/g

/**
 * Terminal output as plain text for the log: escape sequences removed, CRLF folded.
 *
 * @param {string} s
 * @returns {string}
 */
export function stripAnsi(s) {
  return String(s).replace(/\r\n/g, '\n').replace(ANSI_RE, '')
}

/**
 * The alternate-screen state after `s`, starting from `alt`.
 *
 * @param {string} s
 * @param {boolean} alt
 * @returns {boolean}
 */
export function altAfter(s, alt) {
  for (const m of String(s).matchAll(ALT_RE)) {
    alt = m[1] === 'h'
  }
  return alt
}

/**
 * Does `s` enter or leave the alternate screen?
 *
 * @param {string} s
 * @returns {boolean}
 */
export const hasAlt = (s) => /\x1b\[\?(?:1049|1047|47)[hl]/.test(String(s))

/** Token bucket: `rate` bytes per second, burst of one second. */
export class RateCap {
  /**
   * @param {number} rate  bytes/s (0 = no cap)
   * @param {() => number} [now]  ms clock (tests)
   */
  constructor(rate, now = Date.now) {
    this.rate = rate
    this.now = now
    this.tokens = rate
    this.at = now()
  }
  /**
   * How many of `n` bytes may go out now.
   *
   * @param {number} n
   * @returns {number}
   */
  take(n) {
    if (!this.rate) {
      return n
    }
    const t = this.now()
    this.tokens = Math.min(this.rate, this.tokens + ((t - this.at) / 1000) * this.rate)
    this.at = t
    const ok = Math.max(0, Math.min(n, Math.floor(this.tokens)))
    this.tokens -= ok
    return ok
  }
}

/** Last output chunks (by total characters) for clients that missed events. */
export class Ring {
  /** @param {number} max  characters kept */
  constructor(max) {
    this.max = max
    this.chunks = []
    this.size = 0
  }
  /** @param {{seq: number, data: string}} c */
  push(c) {
    this.chunks.push(c)
    this.size += c.data.length
    while (this.size > this.max && this.chunks.length > 1) {
      this.size -= this.chunks.shift().data.length
    }
  }
  /**
   * Chunks after `seq`. `reset`: some were already dropped, so the client clears its screen and
   * replays everything returned.
   *
   * @param {number} seq
   * @returns {{reset: boolean, chunks: {seq: number, data: string}[]}}
   */
  after(seq) {
    const first = this.chunks[0]?.seq
    if (first === undefined) {
      return { reset: false, chunks: [] }
    }
    if (seq < first - 1) {
      return { reset: true, chunks: this.chunks.slice() }
    }
    return { reset: false, chunks: this.chunks.filter((c) => c.seq > seq) }
  }
}

/**
 * Input batches in `seq` order. Duplicates are dropped; early batches wait for the gap until
 * `gapMs`, then the gap is skipped (a lost request must not wedge the terminal).
 */
export class InputOrder {
  /**
   * @param {number} gapMs
   * @param {() => number} [now]
   */
  constructor(gapMs = 2000, now = Date.now) {
    this.next = 1
    this.held = new Map()
    this.gapMs = gapMs
    this.now = now
    this.since = null
  }
  /**
   * Accept one batch.
   *
   * @param {number} seq  1, 2, 3, ... per terminal
   * @param {string} data
   * @returns {string[]}  batches now ready to write, in order
   */
  accept(seq, data) {
    if (!Number.isInteger(seq) || seq < this.next) {
      return []
    }
    this.held.set(seq, data)
    return this.drain()
  }
  /**
   * Batches ready now (also after a gap has waited `gapMs`; call again later while `held.size`).
   *
   * @returns {string[]}
   */
  drain() {
    const out = []
    for (;;) {
      if (this.held.has(this.next)) {
        out.push(this.held.get(this.next))
        this.held.delete(this.next)
        this.next += 1
        this.since = null
        continue
      }
      if (!this.held.size) {
        break
      }
      // a gap: wait, then skip to the lowest held batch
      this.since ??= this.now()
      if (this.now() - this.since < this.gapMs) {
        break
      }
      this.next = Math.min(...this.held.keys())
      this.since = null
    }
    return out
  }
}

/** Defaults for one terminal (plugin config overrides). */
export const TERM_DEFAULTS = {
  flushMs: 16, // output coalescing
  outputRate: 512 * 1024, // bytes/s to the browser; the excess is dropped with a marker
  ringChars: 256 * 1024, // kept for reconnects
  logEveryMs: 1000, // console_input / console_output batching
  logOutputMax: 4000, // characters of output text per console_output event
  logInputMax: 4000, // characters of input per console_input event
}

/** A terminal: the provider's handle plus what the console adds around it. */
export class Term {
  /**
   * @param {{id: string, target: string, handle: object, cfg?: object,
   *          emit: (type: string, data: object) => void,
   *          log: (kind: string, payload: object) => void, now?: () => number}} o
   *   `handle`: `{write, resize, kill, onData, onExit}` (sandbox contract `pty`)
   */
  constructor({ id, target, handle, cfg = {}, emit, log, now = Date.now }) {
    this.id = id
    this.target = target
    this.handle = handle
    this.cfg = { ...TERM_DEFAULTS, ...cfg }
    this.emit = emit
    this.log = log
    this.seq = 0
    this.cap = new RateCap(this.cfg.outputRate, now)
    this.ring = new Ring(this.cfg.ringChars)
    this.order = new InputOrder(2000, now)
    this.pending = ''
    this.dropped = 0
    this.droppedShown = 0
    this.flushTimer = null
    this.logIn = ''
    this.logOut = ''
    this.logOutBytes = 0
    this.logDropped = 0
    this.alt = false
    this.altSeen = false
    this.logTimer = setInterval(() => this.flushLog(), this.cfg.logEveryMs)
    this.logTimer.unref?.()
    this.exited = null
    this.writing = Promise.resolve()
    this.gapTimer = null
    handle.onData((d) => this.onData(d))
    handle.onExit((code) => this.onExit(code))
  }

  /** @param {string|Uint8Array} d  terminal output */
  onData(d) {
    this.pending += typeof d === 'string' ? d : Buffer.from(d).toString('utf8')
    this.flushTimer ||= setTimeout(() => this.flush(), this.cfg.flushMs)
  }

  /** Send coalesced output, within the rate cap. */
  flush() {
    this.flushTimer = null
    if (!this.pending) {
      return
    }
    const want = this.pending.length
    const ok = this.cap.take(want)
    let data = this.pending.slice(0, ok)
    this.dropped += want - ok
    this.pending = ''
    if (this.dropped > this.droppedShown) {
      data += `\r\n\x1b[2m[sandbox-console: ${this.dropped - this.droppedShown} bytes of output dropped (rate cap ${this.cfg.outputRate} B/s)]\x1b[0m\r\n`
      this.logDropped += this.dropped - this.droppedShown
      this.droppedShown = this.dropped
    }
    if (!data) {
      return
    }
    this.seq += 1
    const chunk = { seq: this.seq, data }
    this.ring.push(chunk)
    this.emit('sandbox-console.data', { term: this.id, ...chunk })
    this.noteOutput(data.slice(0, ok))
  }

  /** @param {string} data  output that reached the browser */
  noteOutput(data) {
    const wasAlt = this.alt
    const switched = hasAlt(data)
    this.alt = altAfter(data, this.alt)
    if (this.alt || wasAlt || switched) {
      this.altSeen = true
    }
    this.logOutBytes += data.length
    // no text from the alternate screen (editors, pagers): a chunk that touches it is not logged
    if (!this.alt && !wasAlt && !switched && this.logOut.length < this.cfg.logOutputMax * 2) {
      this.logOut += data
    }
  }

  /**
   * One input batch from the browser.
   *
   * @param {number} seq
   * @param {string} data
   * @returns {Promise<number>}  batches written
   */
  async input(seq, data) {
    if (this.exited) {
      throw new Error('terminal has exited')
    }
    // ordering is decided synchronously; writes are chained so concurrent POSTs never interleave
    const ready = this.order.accept(seq, String(data))
    this.armGap()
    return this.writeAll(ready)
  }

  /** While batches wait behind a gap, look again after the gap time (a lost POST must not wedge). */
  armGap() {
    if (!this.order.held.size || this.gapTimer) {
      return
    }
    this.gapTimer = setTimeout(() => {
      this.gapTimer = null
      if (!this.exited) {
        this.writeAll(this.order.drain()).catch(() => {})
        this.armGap()
      }
    }, this.order.gapMs + 10)
    this.gapTimer.unref?.()
  }

  /**
   * Write batches in order after any write already queued.
   *
   * @param {string[]} ready
   * @returns {Promise<number>}
   */
  async writeAll(ready) {
    let last = this.writing
    for (const d of ready) {
      last = this.writing.then(async () => {
        await this.handle.write(d)
        this.logIn += d
        if (this.logIn.length >= this.cfg.logInputMax) {
          this.flushLog()
        }
      })
      this.writing = last.catch(() => {}) // a failed write does not block later ones
    }
    await last
    return ready.length
  }

  /** @param {number} cols  @param {number} rows */
  async resize(cols, rows) {
    if (!this.exited) {
      await this.handle.resize(cols, rows)
    }
  }

  /** Output the client missed (see Ring.after). */
  tail(after) {
    return { ...this.ring.after(after), seq: this.seq, exited: this.exited }
  }

  /** Write pending audit events. */
  flushLog() {
    if (this.logIn) {
      const text = this.logIn
      this.logIn = ''
      const max = this.cfg.logInputMax
      this.log('console_input', {
        term: this.id,
        target: this.target,
        text: text.slice(0, max),
        bytes: text.length,
        ...(text.length > max ? { truncated: text.length - max } : {}),
      })
    }
    if (this.logOutBytes || this.logDropped) {
      const text = stripAnsi(this.logOut)
      const max = this.cfg.logOutputMax
      this.log('console_output', {
        term: this.id,
        target: this.target,
        text: text.slice(0, max),
        bytes: this.logOutBytes,
        ...(text.length > max ? { truncated: text.length - max } : {}),
        ...(this.altSeen ? { alt_screen: true } : {}),
        ...(this.logDropped ? { dropped: this.logDropped } : {}),
      })
      this.logOut = ''
      this.logOutBytes = 0
      this.logDropped = 0
      this.altSeen = this.alt
    }
  }

  /** @param {number|null} code */
  onExit(code) {
    if (this.exited) {
      return
    }
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flush()
    }
    this.exited = { code: code ?? null }
    clearInterval(this.logTimer)
    clearTimeout(this.gapTimer)
    this.flushLog()
    this.log('console_output', { term: this.id, target: this.target, exit: code ?? null })
    this.emit('sandbox-console.exit', { term: this.id, code: code ?? null })
  }

  /** Kill the terminal (its exit is logged by onExit). */
  async kill() {
    if (!this.exited) {
      await this.handle.kill()
      // a provider that does not report the exit of a killed terminal
      setTimeout(() => this.onExit(null), 3000).unref?.()
    }
  }
}
