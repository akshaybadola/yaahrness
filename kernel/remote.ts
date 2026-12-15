/**
 * Kernel side of out-of-process plugins: the requests a plugin process or a plugin host may send,
 * each executed on that plugin's own `k` (so capability checks and attribution are the same as for
 * an in-process plugin).
 *
 * Two request styles:
 *   - `k.call {plugin?, path, args}`: call `k.<path>(...args)` (the path must be in REMOTE_PATHS).
 *     Functions in args arrive as handles and become async callbacks (see rpc.js).
 *   - named methods (`log.append`, `service.call`, `llm.complete`, `blobs.put`, ...) for plugins
 *     written without the handle machinery (docs/PLUGIN_PROTOCOL.md).
 *
 * Example (what a Python plugin sends to publish a notify sender):
 *   {"jsonrpc":"2.0","id":7,"method":"service.call",
 *    "params":{"name":"notify","method":"addSender","args":[{"$fn":"py:1"}]}}
 */
import crypto from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { forwardedRequestHeaders, remoteAnswerHeaders } from './headers.ts'
import { isOwnPlugin } from './confine.ts'
import { readJson, sendJson } from './util.ts'
import type { Peer } from './rpc.ts'
import type { BlobWriter } from './log.ts'
import type { CapManifest } from './caps.ts'

/* eslint-disable @typescript-eslint/no-explicit-any */
/** A plugin's `k` object (kernel/index.js api(); JS for now, so loosely typed). */
type K = any
/** Request params from a plugin process: untrusted, checked field by field. */
type Params = Record<string, any>

/** The kernel parts this module uses. */
export interface RemoteKernel {
  root?: string
  caps: {
    gate(id: string, manifest: CapManifest, cap: string, value?: string): void
    allows(manifest: CapManifest, cap: string, value?: string): boolean | null
  }
  blobs: {
    put(data: Buffer | string): string
    writer(opts: { maxBytes?: number }): BlobWriter
    has(sha: string): boolean
    get(sha: string): Buffer
  }
  services: { get(name: string): { plugin?: string; impl?: any } | undefined }
  plugins: {
    get(id: string): { manifest?: { serviceMethods?: Record<string, unknown> } } | undefined
  }
  store: {
    open(
      id: string,
    ): { append(kind: string, payload: object, opts?: { actor?: string }): { seq: number } } | null
  }
  config: { plugins?: { blobs?: { maxBytes?: unknown } } }
  logger: { scope(id: string): { debug(m: string, f?: object): void; warn(m: string): void } }
  stoppers: Array<() => unknown>
  remoteProcs?: Map<string, { proc: { kill(): unknown }; plugin: string }>
  remoteProcsStopper?: boolean
  checkSession(pluginId: string, manifest: CapManifest, session: string): void
  emit(session: string, type: string, data: unknown): void
}

/** The plugin a request comes from. */
export interface Caller {
  id: string
  k: K
  manifest: CapManifest
  config: Record<string, any>
}

/** Largest blob one `blobs.put` may carry (bigger ones: blobs.begin / write / commit). */
export const BLOB_PUT_MAX = 16 << 20
/** Default cap of one streamed blob (kernel config `plugins.blobs.maxBytes`). */
export const BLOB_MAX = 512 << 20
/** Streamed uploads idle longer than this are dropped. */
const UPLOAD_IDLE_MS = 10 * 60_000

/** `k` paths a remote plugin may call with `k.call`. */
export const REMOTE_PATHS: ReadonlySet<string> = new Set([
  'log.append',
  'log.read',
  'log.readAll',
  'log.latest',
  'log.create',
  'log.list',
  'log.fork',
  'events.on',
  'events.emit',
  'events.acceptUser',
  'tools.register',
  'tools.list',
  'tools.toolsets',
  'tools.modeSuggestions',
  'tools.dispatch',
  'approvals.grant',
  'policy.add',
  'context.add',
  'context.collect',
  'context.list',
  'services.provide',
  'services.get',
  'services.optional',
  'services.has',
  'http.route',
  'assets',
  'contribute',
  'lifecycle.on',
  'onStop',
  'settings.effective',
  'settings.onChange',
])

/** Plain view of a tool spec handed to a remote policy. */
const specView = (s: Params) => ({
  name: s.name,
  tier: s.tier,
  owner: s.owner,
  description: s.description,
  parameters: s.parameters,
})

/**
 * Wrap the arguments of a few `k` calls whose callbacks receive kernel objects (tool ctx, policy
 * args, HTTP req/res, settings snapshots) so only plain data crosses the process boundary.
 */
function adapt(
  path: string,
  args: any[],
  peer: Peer,
  pluginId: string,
  { pages = false }: { pages?: boolean } = {},
): any[] {
  if (path === 'tools.register') {
    const spec = args[0] || {}
    const run = spec.run
    return [
      {
        ...spec,
        /** Run the remote tool; aborts are forwarded as `tool.cancel`. */
        run: async (
          a: unknown,
          ctx: { callId: string; session: string; actor: string; signal?: AbortSignal },
        ) => {
          /** Forward the abort to the remote plugin. */
          const onAbort = () =>
            peer.notify('tool.cancel', {
              plugin: pluginId,
              call_id: ctx.callId,
              session: ctx.session,
            })
          ctx.signal?.addEventListener('abort', onAbort, { once: true })
          try {
            return await run(a, { session: ctx.session, callId: ctx.callId, actor: ctx.actor })
          } finally {
            ctx.signal?.removeEventListener('abort', onAbort)
          }
        },
      },
    ]
  }
  if (path === 'policy.add') {
    const p = args[0] || {}
    const check = p.check
    return [
      {
        ...p,
        /** Ask the remote policy with plain data only. */
        check: (a: Params) =>
          check({ session: a.session, call: a.call, spec: specView(a.spec), actor: a.actor }),
      },
    ]
  }
  if (path === 'http.route') {
    const [method, p, handler, opts] = args
    return [
      method,
      p,
      /** Forward the request as plain data and write the remote handler's reply. */
      async (
        req: IncomingMessage,
        res: ServerResponse,
        ctx: { params: Record<string, string>; query: URLSearchParams },
      ) => {
        const hasBody = !['GET', 'HEAD'].includes(req.method ?? '')
        const out =
          (await handler({
            method: req.method,
            url: req.url,
            // K-4: never the cookie, token or authorization headers
            headers: forwardedRequestHeaders(req.headers as Record<string, unknown>),
            params: ctx.params,
            query: Object.fromEntries(ctx.query),
            body: hasBody ? await readJson(req) : null,
          })) || {}
        const status =
          Number.isInteger(out.status) && out.status >= 200 && out.status <= 599 ? out.status : 200
        // bodyBase64: binary answers (e.g. a PDF) from plugins that only speak JSON
        const body =
          typeof out.bodyBase64 === 'string' ? Buffer.from(out.bodyBase64, 'base64') : out.body
        // K-21: what a plugin outside the kernel serves never runs as the app
        const headers = remoteAnswerHeaders(out.headers, { pages })
        if (Buffer.isBuffer(body) || typeof body === 'string') {
          headers['content-type'] ||= 'application/octet-stream'
          res.writeHead(status, headers)
          return res.end(body)
        }
        for (const [k, v] of Object.entries(headers)) {
          if (k !== 'content-type' && k !== 'content-length') {
            res.setHeader(k, v)
          }
        }
        return sendJson(res, status, body ?? null)
      },
      opts ?? undefined,
    ]
  }
  if (path === 'settings.effective') {
    const snapshot = args[0]
    return [() => snapshot]
  }
  return args
}

/**
 * Sanitise results that would otherwise hand a remote plugin live kernel objects.
 */
function plain(
  path: string,
  v: any,
  ctx: { kernel: RemoteKernel; pluginId: string; caller: Caller; args: any[] },
): any {
  if (path === 'log.create' || path === 'log.fork') {
    return v ? { id: v.id, title: v.title, parent: v.parent ?? null } : null
  }
  if ((path === 'services.get' || path === 'services.optional') && v) {
    const view = remoteService(ctx.kernel, ctx.caller, ctx.args[0], v)
    return typeof view.spawn === 'function' || typeof view.pty === 'function'
      ? withRemoteSpawn(view, ctx)
      : view
  }
  return v
}

/**
 * What an out-of-process plugin sees of a service (review finding G): only the methods the
 * provider lists in its manifest under `serviceMethods.<name>`, each checking the session it is
 * bound to against the caller's sessions (kernel.checkSession). Plain values and unlisted
 * methods (`hostDir`, `destroy`, ...) stay in the kernel. In-process plugins get the service
 * itself: they share the kernel's memory anyway.
 *
 * Provider manifest:
 *   "serviceMethods": {"sandbox": {"capabilities": {}, "exec": {"session": "0.session"},
 *                                  "readFile": {"session": 0}}}
 *   `session`: where the call's session id is: an argument index, or "<index>.<field>" for a
 *   field of an object argument. A missing value (an optional session) is not checked.
 *
 * @throws {Error} when the provider lists no methods for out-of-process callers
 */
export function remoteService(
  kernel: RemoteKernel,
  caller: Pick<Caller, 'id' | 'manifest'>,
  name: string,
  impl: any,
): Record<string, (...args: any[]) => unknown> {
  const provider = kernel.services.get(name)?.plugin
  const methods = provider
    ? kernel.plugins.get(provider)?.manifest?.serviceMethods?.[name]
    : undefined
  if (!methods || typeof methods !== 'object') {
    throw new Error(
      `service "${name}" offers no methods to out-of-process plugins ` +
        `(serviceMethods.${name} in the plugin.json of ${provider || 'its provider'})`,
    )
  }
  const out: Record<string, (...args: any[]) => unknown> = {}
  for (const [method, rule] of Object.entries(
    methods as Record<string, { session?: unknown } | null>,
  )) {
    if (typeof impl?.[method] !== 'function') {
      continue
    }
    const at = rule?.session
    const [index, field] = at === undefined || at === null ? [] : String(at).split('.')
    /** The method as an out-of-process caller sees it: the session argument checked first. */
    out[method] = (...args: any[]) => {
      if (index !== undefined) {
        const a = args[Number(index)]
        const session = field ? a?.[field] : a
        if (session !== undefined && session !== null && session !== '') {
          kernel.checkSession(caller.id, caller.manifest, String(session))
        }
      }
      return impl[method](...args)
    }
  }
  return out
}

/**
 * A service object whose `spawn` works across the plugin pipe: the kernel keeps the process and
 * the remote plugin gets callbacks for its output and a handle to write to and kill it. Every
 * other method is passed on as it is (bound to the service).
 *
 * Remote form (kernel/host/remote-k.ts turns it back into the stream form for Node hosts):
 *   const p = await sandbox.spawn(session, argv, {env, cwd, onStdout(buf), onStderr(buf), onExit(code)})
 *   await p.write('line\n'); await p.end(); await p.kill()   // p.id names it in the kernel log
 *
 * Output callbacks are called in order and not awaited (no backpressure: meant for interactive
 * traffic such as a language kernel). The process is killed when the kernel stops, or when a
 * callback fails because the plugin's connection is gone.
 */
export function withRemoteSpawn(
  svc: any,
  { kernel, pluginId }: { kernel: RemoteKernel; pluginId: string },
): any {
  const out: Record<string, any> = {}
  for (let o = svc; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
    for (const key of Object.getOwnPropertyNames(o)) {
      if (key !== 'constructor' && !(key in out)) {
        const v = svc[key]
        out[key] = typeof v === 'function' ? v.bind(svc) : v
      }
    }
  }
  const procs = (kernel.remoteProcs ||= new Map<
    string,
    { proc: { kill(): unknown }; plugin: string }
  >())
  if (!kernel.remoteProcsStopper) {
    kernel.remoteProcsStopper = true
    kernel.stoppers.push(() => {
      for (const p of procs.values()) {
        p.proc.kill()
      }
      procs.clear()
    })
  }
  /**
   * Terminal for a remote caller (sandbox contract `pty`): callbacks in, a small handle out.
   *   const t = await sandbox.pty(session, {argv, cols, rows, env?, cwd?, onData(buf), onExit(code)})
   *   await t.write('ls\r'); await t.resize(120, 40); await t.kill()
   * Kept in the same table as spawned processes: killed when the kernel stops or when a callback
   * fails because the plugin is gone.
   */
  if (typeof svc.pty === 'function') {
    /** `pty` across the pipe: the terminal's callbacks become kernel-side function handles. */
    out.pty = async (session: string, o: Params = {}) => {
      const { onData, onExit, ...opts } = o || {}
      const term = await svc.pty(session, opts)
      const id = `${pluginId}:pty-${crypto.randomBytes(4).toString('hex')}`
      procs.set(id, { proc: term, plugin: pluginId })
      const log = kernel.logger.scope(pluginId)
      log.debug('remote pty', { id, session, argv: (opts.argv || []).join(' ') })
      /** Forward a callback; a failure means the plugin is gone, so the terminal goes too. */
      const fire = (fn: unknown, ...a: unknown[]) => {
        if (typeof fn === 'function') {
          Promise.resolve(fn(...a)).catch((e: Error) => {
            if (procs.has(id)) {
              log.warn(`terminal ${id} killed: its plugin stopped answering (${e.message})`)
              procs.delete(id)
              term.kill()
            }
          })
        }
      }
      term.onData((d: unknown) => fire(onData, d))
      term.onExit((code: unknown) => {
        procs.delete(id)
        fire(onExit, code ?? null)
      })
      return {
        id,
        /** Write keystrokes / pasted text. */
        write: async (data: unknown) => {
          await term.write(data)
          return null
        },
        /** Change the terminal size. */
        resize: async (cols: number, rows: number) => {
          await term.resize(cols, rows)
          return null
        },
        /** Kill it. */
        kill: async () => {
          procs.delete(id)
          await term.kill()
          return null
        },
      }
    }
  }
  /** Spawn for a remote caller: callbacks in, a small handle out. */
  out.spawn = async (session: string, argv: string[], o: Params = {}) => {
    const { onStdout, onStderr, onExit, ...opts } = o || {}
    if (typeof svc.spawn !== 'function') {
      throw new Error('this sandbox backend has no spawn (it cannot keep a process running)')
    }
    const proc = await svc.spawn(session, argv, opts)
    const id = `${pluginId}:${crypto.randomBytes(4).toString('hex')}`
    procs.set(id, { proc, plugin: pluginId })
    const log = kernel.logger.scope(pluginId)
    log.debug('remote spawn', { id, session, argv: argv.join(' ') })
    /** Forward a callback; a failure means the plugin is gone, so the process goes too. */
    const fire = (fn: unknown, ...a: unknown[]) => {
      if (typeof fn === 'function') {
        Promise.resolve(fn(...a)).catch((e: Error) => {
          if (procs.has(id)) {
            log.warn(`spawned process ${id} killed: its plugin stopped answering (${e.message})`)
            procs.delete(id)
            proc.kill()
          }
        })
      }
    }
    proc.stdout?.on('data', (d: Buffer) => fire(onStdout, d))
    proc.stderr?.on('data', (d: Buffer) => fire(onStderr, d))
    Promise.resolve(proc.exited).then((code: unknown) => {
      procs.delete(id)
      fire(onExit, code ?? null)
    })
    return {
      id,
      /** Write to the process's stdin (string or bytes). */
      write: (data: string | Buffer) =>
        new Promise((resolve, reject) =>
          proc.stdin.write(data, (e: Error | null | undefined) => (e ? reject(e) : resolve(null))),
        ),
      /** Close its stdin. */
      end: () => {
        proc.stdin.end()
        return null
      },
      /** Kill it. */
      kill: () => {
        proc.kill()
        return null
      },
    }
  }
  return out
}

/**
 * Request handlers for one remote connection.
 *
 * `resolve` maps a request to the plugin it comes from (process plugins: always the same one;
 * plugin hosts: `params.plugin`).
 */
export function kernelMethods({
  kernel,
  resolve,
}: {
  kernel: RemoteKernel
  resolve: (params: Params) => Caller
}): Record<string, (p: Params, peer: Peer) => unknown> {
  /** Throw when a request parameter is missing. */
  const need = (p: Params, key: string) => {
    if (p?.[key] === undefined) {
      throw new Error(`missing "${key}"`)
    }
  }
  /** A string parameter (session ids, kinds, names): anything else is refused. */
  const str = (p: Params, key: string): string => {
    const v = p?.[key]
    if (typeof v !== 'string' || !v) {
      throw new Error(`"${key}" must be a non-empty string`)
    }
    return v
  }
  /** Open streamed uploads of this connection: id -> {writer, plugin, ts}. */
  const uploads = new Map<string, { writer: BlobWriter; plugin: string; ts: number }>()
  /** Check capability "blobs" for the calling plugin and return it. */
  const blobCaller = (p: Params) => {
    const r = resolve(p)
    kernel.caps.gate(r.id, r.manifest, 'blobs')
    return r
  }
  /** Decode a base64 chunk (plain strings are rejected: binary must not be mangled). */
  const b64 = (p: Params) => {
    if (typeof p?.base64 !== 'string') {
      throw new Error('missing "base64"')
    }
    return Buffer.from(p.base64, 'base64')
  }
  /** The open upload `p.upload` of the calling plugin. */
  const upload = (p: Params, id: string) => {
    const u = uploads.get(String(p?.upload))
    if (!u || u.plugin !== id) {
      throw new Error(`no open upload "${p?.upload}"`)
    }
    u.ts = Date.now()
    return u
  }
  const maxBytes = () => Number(kernel.config.plugins?.blobs?.maxBytes) || BLOB_MAX
  return {
    /** Store bytes as a blob in one go: `{base64}` -> `{blob, size}`. Needs capability "blobs". */
    'blobs.put': (p) => {
      const r = blobCaller(p)
      const buf = b64(p)
      if (buf.length > Math.min(BLOB_PUT_MAX, maxBytes())) {
        throw new Error(`blob too large for blobs.put (${buf.length} bytes); use blobs.begin`)
      }
      const blob = kernel.blobs.put(buf)
      r.k.logger.debug('blob stored', { blob, size: buf.length })
      return { blob, size: buf.length }
    },
    /** Start a streamed blob: `{}` -> `{upload}`. */
    'blobs.begin': (p) => {
      const r = blobCaller(p)
      for (const [id, u] of uploads) {
        if (Date.now() - u.ts > UPLOAD_IDLE_MS) {
          u.writer.abort()
          uploads.delete(id)
        }
      }
      const id = crypto.randomBytes(8).toString('hex')
      uploads.set(id, {
        writer: kernel.blobs.writer({ maxBytes: maxBytes() }),
        plugin: r.id,
        ts: Date.now(),
      })
      return { upload: id }
    },
    /** Append a chunk: `{upload, base64}` -> `{size}` (bytes so far). */
    'blobs.write': (p) => {
      const r = blobCaller(p)
      const u = upload(p, r.id)
      try {
        u.writer.write(b64(p))
      } catch (e) {
        uploads.delete(String(p.upload))
        throw e
      }
      return { size: u.writer.size }
    },
    /** Finish: `{upload}` -> `{blob, size}`. */
    'blobs.commit': (p) => {
      const r = blobCaller(p)
      const u = upload(p, r.id)
      uploads.delete(String(p.upload))
      const blob = u.writer.commit()
      r.k.logger.debug('blob stored', { blob, size: u.writer.size })
      return { blob, size: u.writer.size }
    },
    /** Drop an upload: `{upload}`. */
    'blobs.abort': (p) => {
      const r = blobCaller(p)
      const u = upload(p, r.id)
      uploads.delete(String(p.upload))
      u.writer.abort()
      return null
    },
    /** Read a blob: `{blob}` -> `{base64}` or null when it does not exist. Needs "blobs". */
    'blobs.get': (p) => {
      blobCaller(p)
      const sha = String(p?.blob || '')
      if (!kernel.blobs.has(sha)) {
        return null
      }
      const buf = kernel.blobs.get(sha)
      return { base64: buf.toString('base64'), size: buf.length }
    },
    /** Generic: `k.<path>(...args)` on the plugin's own `k`. */
    'k.call': (p, peer) => {
      const caller = resolve(p)
      const { id, k } = caller
      need(p, 'path')
      if (!REMOTE_PATHS.has(p.path)) {
        throw new Error(`k.${p.path} is not available to remote plugins`)
      }
      const parts = p.path.split('.')
      const owner = parts.slice(0, -1).reduce((o: any, key: string) => o[key], k)
      const fn = owner[parts[parts.length - 1] as string]
      const args = Array.isArray(p.args) ? p.args : []
      const pages =
        !!kernel.root && isOwnPlugin({ root: kernel.root }, caller.manifest as { dir?: string })
      return Promise.resolve(fn(...adapt(p.path, args, peer, id, { pages }))).then((v) =>
        plain(p.path, v, { kernel, pluginId: id, caller: resolve(p), args }),
      )
    },
    /** Call a method of a service the plugin may use: `{name, method, args}`. */
    'service.call': async (p) => {
      const r = resolve(p)
      need(p, 'name')
      need(p, 'method')
      // only the methods the provider offers out of process, session-checked (remoteService)
      let impl = remoteService(kernel, r, p.name, r.k.services.get(p.name))
      if (typeof impl[p.method] !== 'function') {
        throw new Error(
          `service "${p.name}" has no method "${p.method}" for out-of-process plugins ` +
            `(serviceMethods in its provider's plugin.json)`,
        )
      }
      if (p.method === 'spawn' || p.method === 'pty') {
        // a process cannot cross the pipe: callbacks and a handle instead (withRemoteSpawn)
        impl = withRemoteSpawn(impl, { kernel, pluginId: r.id })
      }
      return impl[p.method]!(...(Array.isArray(p.args) ? p.args : []))
    },
    /** Progress line of a running tool call (shown live, not logged). */
    'tool.progress': (p) => {
      // into a session the plugin reaches (its tool runs there), not any session's live stream
      const r = resolve(p)
      const session = str(p, 'session')
      kernel.checkSession(r.id, r.manifest, session)
      kernel.emit(session, 'progress', {
        call_id: p.call_id,
        stream: p.stream || 'stdout',
        text: String(p.text ?? ''),
        ...(p.data ? { data: p.data } : {}),
      })
      return null
    },
    /** A log line from the plugin. */
    log: (p) => {
      const logger = resolve(p).k.logger
      const level: 'debug' | 'info' | 'warn' | 'error' = [
        'debug',
        'info',
        'warn',
        'error',
      ].includes(p?.level)
        ? p.level
        : 'info'
      logger[level](String(p?.message ?? ''), ...(p?.fields ? [p.fields] : []))
      return null
    },
    /** Append an event to a session. Params: {session, kind, payload?, actor?}. */
    'log.append': (p) => {
      need(p, 'session')
      need(p, 'kind')
      return resolve(p).k.log.append(p.session, p.kind, p.payload || {}, { actor: p.actor })
    },
    'log.read': (p) => resolve(p).k.log.read(p.session, { since: p.since, kinds: p.kinds }),
    'log.readAll': (p) => resolve(p).k.log.readAll(p.session),
    'log.latest': (p) => resolve(p).k.log.latest(p.session, p.kind),
    'session.list': (p) => resolve(p).k.log.list(),
    /** Create a session for the plugin (`feed: true` makes it a feed). */
    'session.create': (p) => ({
      id: resolve(p).k.log.create({
        title: p?.title,
        ...(p?.feed === true ? { meta: { feed: true } } : {}),
      }).id,
    }),
    'events.emit': (p) => resolve(p).k.events.emit(p.session, p.type, p.data),
    'tools.list': (p) => resolve(p).k.tools.list(),
    'tools.dispatch': (p) => resolve(p).k.tools.dispatch(p.session, p.call, { signal: undefined }),
    /** One model call through the "llm" service, logged as an `llm_call` event. Needs capability "llm". */
    'llm.complete': (p) => {
      const r = resolve(p)
      return llmComplete(kernel, r, p)
    },
  }
}

/** Default timeout of one plugin model call. */
const LLM_TIMEOUT_MS = 300_000

/**
 * Run one non-streaming completion for a remote plugin and log it. The plugin never sees API keys;
 * the kernel calls the "llm" service and appends one `llm_call` event (request and response, or the
 * error) to the session, so every model judgment a plugin makes can be rebuilt from the log.
 *
 * Example params: {session, messages:[{role:'user', content:'…'}], purpose:'judge', model?, provider?}
 * Defaults for provider/model/temperature/effort come from the plugin config key `llm`.
 *
 * @throws {Error} without capability "llm", without an "llm" service, or on an upstream error
 */
export async function llmComplete(
  kernel: RemoteKernel,
  r: Caller,
  p: Params,
): Promise<{ content: string; usage: unknown; seq: number }> {
  const { manifest, config } = r
  if (!kernel.caps.allows(manifest, 'llm')) {
    throw new Error('permission "llm" is not granted in plugin.json (capability "llm")')
  }
  kernel.caps.gate(r.id, manifest, 'llm', p.purpose || '')
  if (!p?.session || !Array.isArray(p.messages) || !p.messages.length) {
    throw new Error('llm.complete needs {session, messages:[...]}')
  }
  kernel.checkSession(r.id, manifest, p.session) // the llm_call event goes into that session
  const llm = kernel.services.get('llm')?.impl
  if (!llm) {
    throw new Error('no plugin provides the "llm" service')
  }
  const d = config?.llm || {}
  const request = {
    provider: p.provider || d.provider || 'azure',
    model: p.model || d.model || '',
    effort: p.effort ?? d.effort ?? '',
    temperature: p.temperature ?? d.temperature ?? '',
    messages: p.messages,
  }
  const purpose = String(p.purpose || '').slice(0, 80)
  const signal = AbortSignal.timeout(Number(d.timeoutMs) || LLM_TIMEOUT_MS)
  let content = ''
  let usage: unknown = null
  const s = kernel.store.open(p.session)
  if (!s) {
    throw new Error(`no such session "${p.session}"`)
  }
  try {
    for await (const delta of llm.stream({ ...request, signal })) {
      if (delta.toolCalls) {
        usage = delta.usage || null
        break
      }
      content += delta.content || ''
    }
  } catch (e) {
    s.append('llm_call', { purpose, request, error: (e as Error).message }, { actor: r.id })
    throw e
  }
  const ev = s.append(
    'llm_call',
    { purpose, request, response: { content, usage } },
    { actor: r.id },
  )
  return { content, usage, seq: ev.seq }
}
