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
import { describeError } from '../errors.js'

/**
 * Build a remote `k`.
 *
 * @param {object} peer  rpc Peer connected to the kernel
 * @param {{id: string, config: object, root: string, home: string, dataDir: string,
 *          kernelVersion: string, secrets: object}} init
 * @param {{pending: Promise[], stoppers: Function[], tools: Map}} state  host bookkeeping
 * @returns {object}
 */
export function remoteK(peer, init, state) {
  const id = init.id
  /** Call `k.<path>(...args)` on the plugin's kernel-side `k`. */
  const call = (path, ...args) => peer.call('k.call', { plugin: id, path, args })
  /** Same, but remember the promise so the loader can wait for registrations made in setup. */
  const reg = (path, ...args) => {
    const p = call(path, ...args)
    state.pending.push(p)
    return p
  }
  /** Fail loudly for calls the remote `k` cannot offer. */
  const unavailable = (name) => () => {
    throw new Error(`k.${name} is not available in a plugin host`)
  }
  return Object.freeze({
    id,
    kernelVersion: init.kernelVersion,
    config: init.config,
    root: init.root,
    home: init.home,
    remote: true,
    /** Private data directory of the plugin (writable in the host). */
    get dataDir() {
      fs.mkdirSync(init.dataDir, { recursive: true, mode: 0o700 })
      return init.dataDir
    },
    /** A declared secret ('' when not declared or not set). */
    env: (name) => String(init.secrets?.[name] ?? '').trim(),
    log: {
      append: (session, kind, payload, opts) => call('log.append', session, kind, payload, opts),
      read: (session, opts) => call('log.read', session, opts),
      readAll: (session) => call('log.readAll', session),
      latest: (session, kind) => call('log.latest', session, kind),
      create: (opts) => call('log.create', opts),
      list: () => call('log.list'),
      fork: (sid, at, opts) => call('log.fork', sid, at, opts),
      open: unavailable('log.open'),
      /**
       * The blob store, async here (in-process it is synchronous: `await` works for both).
       * Needs capability "blobs".
       */
      blobs: {
        put: async (data) =>
          (
            await peer.call('blobs.put', {
              plugin: id,
              base64: Buffer.from(data).toString('base64'),
            })
          ).blob,
        get: async (sha) => {
          const r = await peer.call('blobs.get', { plugin: id, blob: sha })
          return r ? Buffer.from(r.base64, 'base64') : null
        },
        getText: async (sha) => {
          const r = await peer.call('blobs.get', { plugin: id, blob: sha })
          return r ? Buffer.from(r.base64, 'base64').toString('utf8') : null
        },
        has: async (sha) => !!(await peer.call('blobs.get', { plugin: id, blob: sha })),
      },
    },
    events: {
      on: (kind, fn) => reg('events.on', kind, fn),
      emit: (session, type, data) => call('events.emit', session, type, data),
      acceptUser: (kind, opts = {}) => reg('events.acceptUser', kind, opts),
      onEphemeral: unavailable('events.onEphemeral'),
    },
    tools: {
      /** Register a tool; `run` gets a host-side AbortSignal that follows the kernel's. */
      register: (spec) => {
        const run = spec.run
        return reg('tools.register', {
          ...spec,
          /** Run the tool with a local signal and progress helper. */
          run: async (args, rctx) => {
            const ac = new AbortController()
            state.tools.set(rctx.callId, ac)
            try {
              return await run(args, {
                ...rctx,
                signal: ac.signal,
                /** Report progress to the UI (ephemeral). */
                emit: (o) =>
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
      dispatch: (session, c, opts = {}) =>
        call('tools.dispatch', session, c, { ...opts, signal: undefined }),
    },
    approvals: {
      /** "Always allow" a tool in a session this plugin created (capabilities.approvals.grant). */
      grant: (session, g) => call('approvals.grant', session, g),
    },
    policy: { add: (p) => reg('policy.add', p) },
    context: {
      add: (c) => reg('context.add', c),
      collect: (session, opts) => call('context.collect', session, opts),
      list: () => call('context.list'),
    },
    services: {
      provide: (name, impl) => reg('services.provide', name, impl),
      get: async (name) => localSpawn(await call('services.get', name)),
      optional: async (name) => localSpawn(await call('services.optional', name)),
      has: (name) => call('services.has', name),
    },
    http: {
      /** Add an HTTP route; the handler sees a buffered request and a small response object. */
      route: (method, p, handler, opts) =>
        reg('http.route', method, p, (req) => runHandler(handler, req), opts),
      mountRoot: unavailable('http.mountRoot'),
    },
    assets: (dir) => reg('assets', dir),
    contribute: (point, data) => reg('contribute', point, data),
    lifecycle: { on: (name, fn) => reg('lifecycle.on', name, fn) },
    /** Run `fn` when the kernel stops (or the host shuts down). */
    onStop: (fn) => {
      state.stoppers.push(fn)
    },
    settings: {
      effective: (fn) => reg('settings.effective', typeof fn === 'function' ? fn() : fn),
      /** Apply a saved config without a restart (fields with apply: live|sandbox). */
      onChange: (fn) => reg('settings.onChange', fn),
    },
    llm: {
      /** One logged model call (the kernel holds the keys); needs capability "llm". */
      complete: (params) => peer.call('llm.complete', { ...params, plugin: id }),
    },
    /** Log a line prefixed with the plugin id (goes to the kernel log). */
    logger: hostLogger(peer, id),
  })
}

/**
 * Run a Node-style HTTP handler against a buffered request and collect the response.
 *
 * @param {Function} handler  `(req, res, ctx)`
 * @param {{method: string, url: string, headers: object, params: object, query: object, body: any}} r
 * @returns {Promise<{status: number, headers: object, body: string|Buffer|null}>}
 */
export async function runHandler(handler, r) {
  const chunks = []
  let ended
  const done = new Promise((resolve) => (ended = resolve))
  const res = {
    statusCode: 200,
    headers: {},
    headersSent: false,
    /** Set status and headers. */
    writeHead(status, headers = {}) {
      res.statusCode = status
      Object.assign(res.headers, headers)
      res.headersSent = true
      return res
    },
    /** Set one header. */
    setHeader(name, value) {
      res.headers[name] = value
    },
    /** Append a body chunk. */
    write(chunk) {
      chunks.push(Buffer.from(chunk))
      return true
    },
    /** Finish the response. */
    end(chunk) {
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
 *
 * @param {object} peer
 * @param {string} id
 * @returns {Function}
 */
export function hostLogger(peer, id) {
  /** Send one line at a level. */
  const send = (level, a) =>
    peer.notify('log', {
      plugin: id,
      level,
      message: a
        .map((x) =>
          x instanceof Error
            ? describeError(x).text
            : typeof x === 'string'
              ? x
              : JSON.stringify(x),
        )
        .join(' '),
    })
  const f = (...a) => send('info', a)
  f.debug = (...a) => send('debug', a)
  f.info = f
  f.warn = (...a) => send('warn', a)
  f.error = (...a) => send('error', a)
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
 *
 * @param {object|null} svc  decoded service (its methods are remote functions)
 * @returns {object|null}
 */
export function localSpawn(svc) {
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
          pty: async (session, opts = {}) => {
            const dataFns = []
            const exitFns = []
            const early = [] // output before the caller's onData (none is lost)
            let exited = null
            const h = await remotePty(session, {
              argv: opts.argv,
              cols: opts.cols,
              rows: opts.rows,
              env: opts.env,
              cwd: opts.cwd,
              onData: (b) => {
                if (!dataFns.length) early.push(b)
                for (const fn of dataFns) fn(b)
              },
              onExit: (code) => {
                exited = { code }
                for (const fn of exitFns) fn(code)
              },
            })
            return {
              id: h.id,
              write: (data) => h.write(data),
              resize: (cols, rows) => h.resize(cols, rows),
              kill: () => h.kill(),
              onData: (fn) => {
                dataFns.push(fn)
                for (const b of early.splice(0)) fn(b)
              },
              onExit: (fn) => {
                if (exited) fn(exited.code)
                else exitFns.push(fn)
              },
            }
          },
        }
      : {}),
    /** Spawn in the kernel; streams here. */
    spawn: async (session, argv, opts = {}) => {
      if (typeof remote !== 'function') {
        throw new Error('this sandbox backend has no spawn (it cannot keep a process running)')
      }
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      let done
      const exited = new Promise((resolve) => (done = resolve))
      const h = await remote(session, argv, {
        env: opts.env,
        cwd: opts.cwd,
        onStdout: (b) => {
          stdout.write(b)
        },
        onStderr: (b) => {
          stderr.write(b)
        },
        onExit: (code) => {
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
