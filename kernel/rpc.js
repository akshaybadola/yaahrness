/**
 * A JSON-RPC 2.0 peer over JSON lines, used both by the kernel (to talk to process plugins and
 * plugin hosts) and by the plugin host (to talk to the kernel). Functions inside params and
 * results travel as handles `{"$fn": "<id>"}`: the receiver gets an async function that calls back
 * through `fn.call`, so callbacks (event handlers, tool `run`, service methods) work across processes.
 *
 * Example:
 *   const peer = new Peer({ send: (o) => child.stdin.write(JSON.stringify(o) + '\n'),
 *                           methods: { ping: () => 'pong' } })
 *   lines(child.stdout, (m) => peer.receive(m))
 *   await peer.call('tool.call', { tool: 'echo', args: {} })
 */
import readline from 'node:readline'

/** Feed every JSON line of a readable stream to `onMessage` (non-JSON lines go to `onJunk`). */
export function lines(readable, onMessage, onJunk = () => {}) {
  const rl = readline.createInterface({ input: readable })
  rl.on('line', (line) => {
    if (!line.trim()) {
      return
    }
    let m
    try {
      m = JSON.parse(line)
    } catch {
      return onJunk(line)
    }
    onMessage(m)
  })
  return rl
}

/** One end of a JSON-RPC connection with function handles. */
export class Peer {
  /**
   * @param {{send: (msg: object) => void, methods?: object, name?: string,
   *          onNotify?: (method: string, params: object) => void}} options
   *   `methods`: request handlers `(params, peer) => result`; `onNotify` gets unknown notifications.
   */
  constructor({ send, methods = {}, name = 'peer', onNotify = () => {} }) {
    this.send = send
    this.methods = methods
    this.name = name
    this.onNotify = onNotify
    this.nextId = 1
    this.waiting = new Map()
    this.fns = new Map()
    this.nextFn = 1
    this.dead = null
  }

  /**
   * Send a request and wait for the result.
   *
   * @param {string} method
   * @param {object} [params]
   * @returns {Promise<any>}
   */
  call(method, params = {}) {
    return new Promise((resolve, reject) => {
      if (this.dead) {
        return reject(new Error(this.dead))
      }
      const id = this.nextId++
      this.waiting.set(id, { resolve, reject })
      this.send({ jsonrpc: '2.0', id, method, params: this.encode(params) })
    })
  }

  /** Send a notification (no reply). */
  notify(method, params = {}) {
    if (!this.dead) {
      this.send({ jsonrpc: '2.0', method, params: this.encode(params) })
    }
  }

  /** Reject everything pending and refuse new calls. */
  close(reason = 'connection closed') {
    this.dead = this.dead || reason
    for (const w of this.waiting.values()) {
      w.reject(new Error(this.dead))
    }
    this.waiting.clear()
  }

  /**
   * Handle one incoming message (request, notification or response).
   *
   * @param {object} m
   */
  async receive(m) {
    if (m.method) {
      const params = this.decode(m.params || {})
      if (m.method === 'fn.call') {
        return this.reply(m, async () => {
          const fn = this.fns.get(params.id)
          if (!fn) {
            throw new Error(`unknown function handle "${params.id}"`)
          }
          return fn(...(params.args || []))
        })
      }
      const fn = this.methods[m.method]
      if (m.id === undefined) {
        return fn ? fn(params, this) : this.onNotify(m.method, params)
      }
      return this.reply(m, () => {
        if (!fn) {
          throw new Error(`unknown method "${m.method}"`)
        }
        return fn(params, this)
      })
    }
    if (m.id !== undefined && this.waiting.has(m.id)) {
      const w = this.waiting.get(m.id)
      this.waiting.delete(m.id)
      if (m.error) {
        w.reject(new Error(m.error.message || 'remote error'))
      } else {
        w.resolve(this.decode(m.result))
      }
    }
  }

  /** Run a request handler and send its result or error. */
  async reply(m, run) {
    try {
      const result = await run()
      this.send({ jsonrpc: '2.0', id: m.id, result: this.encode(result ?? null) })
    } catch (e) {
      this.send({ jsonrpc: '2.0', id: m.id, error: { message: e?.message || String(e) } })
    }
  }

  /**
   * Make a value JSON-safe: functions become handles; class instances keep their data and methods
   * (as handles); cycles and values deeper than 30 levels become null.
   *
   * @param {any} v
   * @returns {any}
   */
  encode(v, seen = new Set(), depth = 0) {
    if (typeof v === 'function') {
      const id = `${this.name}:${this.nextFn++}`
      this.fns.set(id, v)
      return { $fn: id }
    }
    if (v === null || typeof v !== 'object') {
      return v
    }
    if (seen.has(v) || depth > 30) {
      return null
    }
    if (v instanceof Date) {
      return v.toISOString()
    }
    if (typeof AbortSignal !== 'undefined' && v instanceof AbortSignal) {
      return null
    }
    if (Buffer.isBuffer(v)) {
      return { $b64: v.toString('base64') }
    }
    seen.add(v)
    try {
      if (Array.isArray(v)) {
        return v.map((x) => this.encode(x, seen, depth + 1))
      }
      const out = {}
      for (const [key, x] of Object.entries(v)) {
        out[key] = this.encode(x, seen, depth + 1)
      }
      let proto = Object.getPrototypeOf(v)
      while (proto && proto !== Object.prototype) {
        for (const key of Object.getOwnPropertyNames(proto)) {
          const d = Object.getOwnPropertyDescriptor(proto, key)
          if (key !== 'constructor' && !(key in out) && typeof d.value === 'function') {
            out[key] = this.encode(d.value.bind(v), seen, depth + 1)
          }
        }
        proto = Object.getPrototypeOf(proto)
      }
      return out
    } finally {
      seen.delete(v)
    }
  }

  /**
   * Turn handles back into callable async functions (and `$b64` into Buffers).
   *
   * @param {any} v
   * @returns {any}
   */
  decode(v) {
    if (v === null || typeof v !== 'object') {
      return v
    }
    if (Array.isArray(v)) {
      return v.map((x) => this.decode(x))
    }
    if (typeof v.$fn === 'string' && Object.keys(v).length === 1) {
      const id = v.$fn
      /** Call the remote function behind the handle. */
      const remote = (...args) => this.call('fn.call', { id, args })
      remote.handle = id
      return remote
    }
    if (typeof v.$b64 === 'string' && Object.keys(v).length === 1) {
      return Buffer.from(v.$b64, 'base64')
    }
    const out = {}
    for (const [key, x] of Object.entries(v)) {
      out[key] = this.decode(x)
    }
    return out
  }
}
