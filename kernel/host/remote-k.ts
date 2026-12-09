/**
 * The `k` a Node plugin receives inside a plugin host: the same shape as the in-process `k`
 * (docs/PLUGIN_CONTRACT.md), but every kernel call is a request to the kernel and returns a
 * Promise. Plugins written "async-safe" (they `await` service lookups, log reads and registrations)
 * run unchanged in either place.
 *
 * Differences from the in-process `k`:
 *   - `services.get/optional/has`, `log.*`, `tools.list/dispatch`, `context.collect/list` return Promises;
 *     service methods are async.
 *   - tool `run(args, ctx)` gets `ctx = {session, callId, actor, signal, emit}`; policies get
 *     `{session, call, spec, actor}` (no `kernel`).
 *   - HTTP handlers get a request with the body already read (`ctx.json()` returns it) and a small
 *     response object (`writeHead`, `setHeader`, `statusCode`, `write`, `end`); no streaming.
 *   - `settings.effective(fn)` reports a snapshot (call it again to update).
 *   - `events.onEphemeral` and `http.mountRoot` are not available; use `llm.complete` instead of
 *     streaming from the `llm` service.
 *
 * Example:
 *   const k = remoteK(peer, init)
 *   const budget = await k.services.get('budget')
 *   await budget.record('vm_hours', 0.5)
 */
import { PassThrough, Writable } from 'node:stream'
import fs from 'node:fs'
import { describeError } from '../errors.ts'

/**
 * Build a remote `k`.
 */
export function remoteK(peer: any, init: any, state: any) {
  const id = init.id
  /** Call `k.<path>(...args)` on the plugin's kernel-side `k`. */
  const call = (path: string, ...args: any[]) => peer.call('k.call', { plugin: id, path, args })
  /** Same, but remember the promise so the loader can wait for registrations made in setup. */
  const reg = (path: string, ...args: any[]) => {
    const p = call(path, ...args)
    state.pending.push(p)
    return p
  }
  /** Fail loudly for calls the remote `k` cannot offer. */
  const unavailable = (name: string) => () => {
    throw new Error(`k.${name} is not available in a plugin host`)
  }
  return Object.freeze({
    id,
    kernelVersion: init.kernelVersion,
    config: init.config,
    root: init.root,
    home: init.home,
    configPath: init.configPath ?? null,
    remote: true,
    /** Private data directory of the plugin (writable in the host). */
    get dataDir() {
      fs.mkdirSync(init.dataDir, { recursive: true, mode: 0o700 })
      return init.dataDir
    },
    /** A declared secret ('' when not declared or not set). */
    env: (name: string) => String(init.secrets?.[name] ?? '').trim(),
    log: {
      /** Append an event (the kernel checks reach and stamps origin). */
      append: (session: string, kind: string, payload: any, opts: any) =>
        call('log.append', session, kind, payload, opts),
      read: (session: string, opts: any) => call('log.read', session, opts),
      readAll: (session: string) => call('log.readAll', session),
      latest: (session: string, kind: string) => call('log.latest', session, kind),
      create: (opts: any) => call('log.create', opts),
      list: () => call('log.list'),
      fork: (sid: string, at: number, opts: any) => call('log.fork', sid, at, opts),
      open: unavailable('log.open'),
      /**
       * The blob store, async here (in-process it is synchronous: `await` works for both).
       * Needs capability "blobs".
       */
      blobs: {
        /** Store bytes in the blob store; resolves to their sha. */
        put: async (data: any) =>
          (
            await peer.call('blobs.put', {
              plugin: id,
              base64: Buffer.from(data).toString('base64'),
            })
          ).blob,
        /** A blob's bytes, or null. */
        get: async (sha: any) => {
          const r = await peer.call('blobs.get', { plugin: id, blob: sha })
          return r ? Buffer.from(r.base64, 'base64') : null
        },
        /** A blob as UTF-8 text, or null. */
        getText: async (sha: any) => {
          const r = await peer.call('blobs.get', { plugin: id, blob: sha })
          return r ? Buffer.from(r.base64, 'base64').toString('utf8') : null
        },
        has: async (sha: any) => !!(await peer.call('blobs.get', { plugin: id, blob: sha })),
      },
    },
    events: {
      on: (kind: string, fn: any) => reg('events.on', kind, fn),
      emit: (session: string, type: string, data: any) => call('events.emit', session, type, data),
      acceptUser: (kind: string, opts = {}) => reg('events.acceptUser', kind, opts),
      onEphemeral: unavailable('events.onEphemeral'),
    },
    tools: {
      /** Register a tool; `run` gets a host-side AbortSignal that follows the kernel's. */
      register: (spec: any) => {
        const run = spec.run
        return reg('tools.register', {
          ...spec,
          /** Run the tool with a local signal and progress helper. */
          run: async (args: any, rctx: any) => {
            const ac = new AbortController()
            state.tools.set(rctx.callId, ac)
            try {
              return await run(args, {
                ...rctx,
                signal: ac.signal,
                /** Report progress to the UI (ephemeral). */
                emit: (o: any) =>
                  peer.notify('tool.progress', {
                    plugin: id,
                    session: rctx.session,
                    call_id: rctx.callId,
                    ...o,
                  }),
              })
            } finally {
              state.tools.delete(rctx.callId)
            }
          },
        })
      },
      list: () => call('tools.list'),
      /** Run a tool call through the kernel's dispatcher. */
      dispatch: (session: string, c: any, opts = {}) =>
        call('tools.dispatch', session, c, { ...opts, signal: undefined }),
    },
    approvals: {
      /** "Always allow" a tool in a session this plugin created (capabilities.approvals.grant). */
      grant: (session: string, g: any) => call('approvals.grant', session, g),
    },
    policy: { add: (p: string) => reg('policy.add', p) },
    context: {
      add: (c: any) => reg('context.add', c),
      collect: (session: string, opts: any) => call('context.collect', session, opts),
      list: () => call('context.list'),
    },
    services: {
      provide: (name: string, impl: any) => reg('services.provide', name, impl),
      get: async (name: string) => localSpawn(await call('services.get', name)),
      optional: async (name: string) => localSpawn(await call('services.optional', name)),
      has: (name: string) => call('services.has', name),
    },
    http: {
      /** Add an HTTP route; the handler sees a buffered request and a small response object. */
      route: (method: string, p: string, handler: any, opts: any) =>
        reg('http.route', method, p, (req: any) => runHandler(handler, req), opts),
      mountRoot: unavailable('http.mountRoot'),
    },
    assets: (dir: string) => reg('assets', dir),
    contribute: (point: string, data: any) => reg('contribute', point, data),
    lifecycle: { on: (name: string, fn: any) => reg('lifecycle.on', name, fn) },
    /** Run `fn` when the kernel stops (or the host shuts down). */
    onStop: (fn: any) => {
      state.stoppers.push(fn)
    },
    settings: {
      effective: (fn: any) => reg('settings.effective', typeof fn === 'function' ? fn() : fn),
      /** Apply a saved config without a restart (fields with apply: live|sandbox). */
      onChange: (fn: any) => reg('settings.onChange', fn),
    },
    llm: {
      /** One logged model call (the kernel holds the keys); needs capability "llm". */
      complete: (params: any) => peer.call('llm.complete', { ...params, plugin: id }),
    },
    /** Log a line prefixed with the plugin id (goes to the kernel log). */
    logger: hostLogger(peer, id),
  })
}

/**
 * Run a Node-style HTTP handler against a buffered request and collect the response.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
export async function runHandler(
  handler: any,
  r: any,
): Promise<{ status: number; headers: Record<string, unknown>; body: Buffer }> {
  const chunks: Buffer[] = []
  let ended: () => void = () => {}
  const done = new Promise<void>((resolve) => (ended = resolve))
  const res: any = {
    statusCode: 200,
    headers: {} as Record<string, unknown>,
    headersSent: false,
    /** Set status and headers. */
    writeHead(status: number, headers = {}) {
      res.statusCode = status
      Object.assign(res.headers, headers)
      res.headersSent = true
      return res
    },
    /** Set one header. */
    setHeader(name: string, value: string) {
      res.headers[name] = value
    },
    /** Append a body chunk. */
    write(chunk: any) {
      chunks.push(Buffer.from(chunk))
      return true
    },
    /** Finish the response. */
    end(chunk: any) {
      if (chunk !== undefined) {
        chunks.push(Buffer.from(chunk))
      }
      ended()
    },
    /** Event hooks are accepted and ignored (no streaming). */
    on() {
      return res
    },
  }
  const req = { method: r.method, url: r.url, headers: r.headers || {} }
  await handler(req, res, {
    params: r.params || {},
    query: new URLSearchParams(r.query || {}),
    /** The request body (already parsed as JSON by the kernel). */
    json: async () => r.body ?? {},
  })
  await Promise.race([done, new Promise((resolve) => setTimeout(resolve, 30_000))])
  return { status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }
}

/**
 * A logger for a hosted plugin with the same shape as the kernel's (`f(...)`, `.debug/.info/.warn/
 * .error`); lines go to the kernel log under the plugin's id. Errors keep their cause chain.
 */
export function hostLogger(peer: any, id: string) {
  /** Send one line at a level. */
  const send = (level: any, a: any) =>
    peer.notify('log', {
      plugin: id,
      level,
      message: a
        .map((x: any) =>
          x instanceof Error
            ? describeError(x).text
            : typeof x === 'string'
              ? x
              : JSON.stringify(x),
        )
        .join(' '),
    })
  const f = (...a: any[]) => send('info', a)
  f.debug = (...a: any[]) => send('debug', a)
  f.info = f
  f.warn = (...a: any[]) => send('warn', a)
  f.error = (...a: any[]) => send('error', a)
  f.isDebug = () => false
  return f
}

/**
 * Give a remote service's `spawn` the same stream form as in-process: the kernel keeps the process
 * and calls back with its output (kernel/remote.js withRemoteSpawn); here that becomes stdout and
 * stderr streams, a writable stdin, kill() and an `exited` promise, so plugin code is the same in
 * both runtimes.
 *
 * Example:
 *   const sb = await k.services.get('sandbox')
 *   const p = await sb.spawn(session, ['python3', '-u', 'bridge.py'])
 *   p.stdout.on('data', …); p.stdin.write('{"op":"ping"}\n'); await p.exited
 */
export function localSpawn(svc: any) {
  if (!svc || (typeof svc.spawn !== 'function' && typeof svc.pty !== 'function')) {
    return svc
  }
  const remote = svc.spawn
  const remotePty = svc.pty
  return {
    ...svc,
    // sandbox contract `pty`: {write, resize, kill, onData(fn), onExit(fn)} here; the kernel
    // keeps the terminal and calls back (kernel/remote.js)
    ...(typeof remotePty === 'function'
      ? {
          /** Open a terminal in the kernel; its output arrives here. */
          pty: async (
            session: string,
            opts: {
              argv?: string[]
              cols?: number
              rows?: number
              env?: object
              cwd?: string
            } = {},
          ) => {
            const dataFns: Array<(b: any) => void> = []
            const exitFns: Array<(code: number) => void> = []
            const early: any[] = [] // output before the caller's onData (none is lost)
            let exited: { code: number } | null = null
            const h = await remotePty(session, {
              argv: opts.argv,
              cols: opts.cols,
              rows: opts.rows,
              env: opts.env,
              cwd: opts.cwd,
              /** Terminal output from the kernel: held until the plugin listens. */
              onData: (b: any) => {
                if (!dataFns.length) {
                  early.push(b)
                }
                for (const fn of dataFns) {
                  fn(b)
                }
              },
              /** The terminal exited: tell the listeners (later ones learn it when they subscribe). */
              onExit: (code: number) => {
                exited = { code }
                for (const fn of exitFns) {
                  fn(code)
                }
              },
            })
            return {
              id: h.id,
              write: (data: any) => h.write(data),
              resize: (cols: any, rows: any) => h.resize(cols, rows),
              kill: () => h.kill(),
              /** Listen to the terminal's output (gets what arrived before, first). */
              onData: (fn: any) => {
                dataFns.push(fn)
                for (const b of early.splice(0)) {
                  fn(b)
                }
              },
              /** Listen for the terminal's exit (called at once when it has exited). */
              onExit: (fn: any) => {
                if (exited) {
                  fn((exited as { code: number }).code)
                } else {
                  exitFns.push(fn)
                }
              },
            }
          },
        }
      : {}),
    /** Spawn in the kernel; streams here. */
    spawn: async (session: string, argv: any, opts: { env?: object; cwd?: string } = {}) => {
      if (typeof remote !== 'function') {
        throw new Error('this sandbox backend has no spawn (it cannot keep a process running)')
      }
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      let done: (code: number) => void = () => {}
      const exited = new Promise<number>((resolve) => (done = resolve))
      const h = await remote(session, argv, {
        env: opts.env,
        cwd: opts.cwd,
        /** Process stdout from the kernel into the plugin's stream. */
        onStdout: (b: any) => {
          stdout.write(b)
        },
        /** Process stderr from the kernel into the plugin's stream. */
        onStderr: (b: any) => {
          stderr.write(b)
        },
        /** The process exited: end both streams and report its code. */
        onExit: (code: number) => {
          stdout.end()
          stderr.end()
          done(code)
        },
      })
      const stdin = new Writable({
        write: (chunk, _enc, cb) => h.write(chunk).then(() => cb(), cb),
        final: (cb) => h.end().then(() => cb(), cb),
      })
      stdin.on('error', () => {})
      return { id: h.id, stdin, stdout, stderr, kill: () => h.kill(), exited }
    },
  }
}
