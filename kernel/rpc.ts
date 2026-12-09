/**
 * A JSON-RPC 2.0 peer over JSON lines, used both by the kernel (to talk to process plugins and
 * plugin hosts) and by the plugin host (to talk to the kernel). Functions inside params and
 * results travel as handles `{"$fn": "<id>"}`: the receiver gets an async function that calls back
 * through `fn.call`, so callbacks (event handlers, tool `run`, service methods) work across processes.
 *
 * Messages come from another process (a plugin): everything here treats them as untrusted input.
 * Lines are capped (`MAX_LINE`), method names are looked up as own properties only, and keys
 * that would change an object's prototype are dropped.
 *
 * Example:
 *   const peer = new Peer({ send: (o) => child.stdin.write(JSON.stringify(o) + '\n'),
 *                           methods: { ping: () => 'pong' } })
 *   lines(child.stdout, (m) => peer.receive(m))
 *   await peer.call('tool.call', { tool: 'echo', args: {} })
 */
import type { Readable } from 'node:stream'

/** Longest JSON line accepted from a peer (bytes). Longer lines are dropped, not buffered. */
export const MAX_LINE = 32 * 1024 * 1024

type Json = null | boolean | number | string | Json[] | { [k: string]: Json }
type RpcId = number | string

export interface RpcMessage {
  jsonrpc?: '2.0'
  id?: RpcId
  method?: string
  params?: unknown
  result?: unknown
  error?: { message?: string }
}

/** A request handler: `(params, peer) => result`. */
export type Method = (params: any, peer: Peer) => unknown
/** A decoded function handle: calling it calls the remote function. */
export type RemoteFn = ((...args: unknown[]) => Promise<unknown>) & { handle: string }

/** Keys never copied into decoded/encoded objects: assigning them would set the prototype. */
const UNSAFE_KEYS = new Set(['__proto__'])

/** A plain object (not null, not an array)? */
const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)

/**
 * Feed every JSON line of a readable stream to `onMessage` (non-JSON lines go to `onJunk`).
 * A line longer than `maxLine` bytes is dropped as it arrives (it never sits in memory whole);
 * `onJunk` gets a short note instead.
 */
export function lines(
  readable: Readable,
  onMessage: (m: unknown) => void,
  onJunk: (line: string) => void = () => {},
  { maxLine = MAX_LINE }: { maxLine?: number } = {},
): { close(): void } {
  let parts: Buffer[] = []
  let size = 0
  let dropping = false
  /** Handle one complete line. */
  const line = (buf: Buffer) => {
    const text = buf.toString('utf8')
    if (!text.trim()) {
      return
    }
    let m: unknown
    try {
      m = JSON.parse(text)
    } catch {
      onJunk(text.replace(/\r$/, ''))
      return
    }
    onMessage(m)
  }
  /** Split a chunk at newlines; cap the partial line. */
  const onData = (chunk: Buffer | string) => {
    let buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    for (;;) {
      const nl = buf.indexOf(10)
      if (nl === -1) {
        if (!dropping) {
          size += buf.length
          if (size > maxLine) {
            dropping = true
            parts = []
            onJunk(`[line longer than ${maxLine} bytes dropped]`)
          } else {
            parts.push(buf)
          }
        }
        return
      }
      const head = buf.subarray(0, nl)
      if (dropping) {
        dropping = false
      } else if (size + head.length > maxLine) {
        onJunk(`[line longer than ${maxLine} bytes dropped]`)
      } else {
        line(parts.length ? Buffer.concat([...parts, head]) : head)
      }
      parts = []
      size = 0
      buf = buf.subarray(nl + 1)
    }
  }
  /** Flush a last line without a newline at the end of the stream. */
  const onEnd = () => {
    if (!dropping && parts.length) {
      line(Buffer.concat(parts))
    }
    parts = []
    size = 0
  }
  readable.on('data', onData)
  readable.on('end', onEnd)
  return {
    /** Stop reading: detach the stream listeners. */
    close() {
      readable.off('data', onData)
      readable.off('end', onEnd)
    },
  }
}

/** One end of a JSON-RPC connection with function handles. */
export class Peer {
  readonly send: (msg: RpcMessage) => void
  readonly methods: Record<string, Method>
  readonly name: string
  readonly onNotify: (method: string, params: any) => void
  nextId = 1
  readonly waiting = new Map<RpcId, { resolve(v: unknown): void; reject(e: Error): void }>()
  readonly fns = new Map<string, (...args: any[]) => unknown>()
  nextFn = 1
  dead: string | null = null

  /**
   * `methods`: request handlers `(params, peer) => result`; `onNotify` gets unknown notifications.
   */
  constructor({
    send,
    methods = {},
    name = 'peer',
    onNotify = () => {},
  }: {
    send: (msg: RpcMessage) => void
    methods?: Record<string, Method>
    name?: string
    onNotify?: (method: string, params: any) => void
  }) {
    this.send = send
    this.methods = methods
    this.name = name
    this.onNotify = onNotify
  }

  /** Send a request and wait for the result. */
  call(method: string, params: object = {}): Promise<any> {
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
  notify(method: string, params: object = {}): void {
    if (!this.dead) {
      this.send({ jsonrpc: '2.0', method, params: this.encode(params) })
    }
  }

  /** Reject everything pending and refuse new calls. */
  close(reason: string = 'connection closed'): void {
    this.dead = this.dead || reason
    for (const w of this.waiting.values()) {
      w.reject(new Error(this.dead))
    }
    this.waiting.clear()
  }

  /** Handle one incoming message (request, notification or response). Malformed ones are ignored. */
  async receive(raw: unknown): Promise<unknown> {
    if (!isRecord(raw)) {
      return undefined
    }
    const m = raw as RpcMessage
    const id = typeof m.id === 'number' || typeof m.id === 'string' ? m.id : undefined
    if (typeof m.method === 'string') {
      const method = m.method
      const params = this.decode(m.params ?? {}) as any
      if (method === 'fn.call') {
        return this.reply(id, async () => {
          const fn =
            isRecord(params) && typeof params['id'] === 'string'
              ? this.fns.get(params['id'])
              : undefined
          if (!fn) {
            throw new Error(
              `unknown function handle "${isRecord(params) ? String(params['id']) : '?'}"`,
            )
          }
          return fn(...(Array.isArray(params['args']) ? params['args'] : []))
        })
      }
      // own properties only: "toString", "__proto__" & co. are not methods
      const fn = Object.hasOwn(this.methods, method) ? this.methods[method] : undefined
      if (id === undefined) {
        return fn ? fn(params, this) : this.onNotify(method, params)
      }
      return this.reply(id, () => {
        if (!fn) {
          throw new Error(`unknown method "${method}"`)
        }
        return fn(params, this)
      })
    }
    if (id !== undefined) {
      const w = this.waiting.get(id)
      if (w) {
        this.waiting.delete(id)
        if (m.error) {
          w.reject(new Error(String(m.error.message || 'remote error')))
        } else {
          w.resolve(this.decode(m.result))
        }
      }
    }
    return undefined
  }

  /** Run a request handler and send its result or error (no reply without an id). */
  async reply(id: RpcId | undefined, run: () => unknown): Promise<void> {
    try {
      const result = await run()
      if (id !== undefined) {
        this.send({ jsonrpc: '2.0', id, result: this.encode(result ?? null) })
      }
    } catch (e) {
      if (id !== undefined) {
        this.send({ jsonrpc: '2.0', id, error: { message: (e as Error)?.message || String(e) } })
      }
    }
  }

  /**
   * Make a value JSON-safe: functions become handles; class instances keep their data and methods
   * (as handles); cycles and values deeper than 30 levels become null.
   */
  encode(v: unknown, seen: Set<object> = new Set(), depth: number = 0): Json | { $fn: string } {
    if (typeof v === 'function') {
      const id = `${this.name}:${this.nextFn++}`
      this.fns.set(id, v as (...args: any[]) => unknown)
      return { $fn: id }
    }
    if (v === null || typeof v !== 'object') {
      return v === undefined ? (undefined as unknown as Json) : (v as Json)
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
        return v.map((x) => this.encode(x, seen, depth + 1)) as Json[]
      }
      const out: Record<string, Json> = {}
      for (const [key, x] of Object.entries(v)) {
        if (!UNSAFE_KEYS.has(key)) {
          out[key] = this.encode(x, seen, depth + 1) as Json
        }
      }
      let proto = Object.getPrototypeOf(v)
      while (proto && proto !== Object.prototype) {
        for (const key of Object.getOwnPropertyNames(proto)) {
          const d = Object.getOwnPropertyDescriptor(proto, key)
          if (
            key !== 'constructor' &&
            !UNSAFE_KEYS.has(key) &&
            !(key in out) &&
            typeof d?.value === 'function'
          ) {
            out[key] = this.encode(d.value.bind(v), seen, depth + 1) as Json
          }
        }
        proto = Object.getPrototypeOf(proto)
      }
      return out
    } finally {
      seen.delete(v)
    }
  }

  /** Turn handles back into callable async functions (and `$b64` into Buffers). */
  decode(v: unknown): unknown {
    if (v === null || typeof v !== 'object') {
      return v
    }
    if (Array.isArray(v)) {
      return v.map((x) => this.decode(x))
    }
    const o = v as Record<string, unknown>
    const keys = Object.keys(o)
    if (typeof o['$fn'] === 'string' && keys.length === 1) {
      const id = o['$fn']
      /** Call the remote function behind the handle. */
      const remote = ((...args: unknown[]) => this.call('fn.call', { id, args })) as RemoteFn
      remote.handle = id
      return remote
    }
    if (typeof o['$b64'] === 'string' && keys.length === 1) {
      return Buffer.from(o['$b64'], 'base64')
    }
    const out: Record<string, unknown> = {}
    for (const key of keys) {
      if (!UNSAFE_KEYS.has(key)) {
        out[key] = this.decode(o[key])
      }
    }
    return out
  }
}
