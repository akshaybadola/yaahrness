/**
 * The kernel: session log + event bus + tool dispatcher + plugin loader + HTTP/SSE API. Nothing
 * else. Everything users see or the agent does is a plugin (see docs/PLUGIN_CONTRACT.md).
 *
 * Example:
 *   const kernel = await createKernel({ root: process.cwd() })
 *   const session = kernel.store.create({ title: 'Demo' })
 *   await kernel.tools.dispatch(session.id, { id: 'c1', name: 'echo', args: { text: 'hi' } })
 *   await kernel.stop()
 */
import path from 'node:path'
import fs from 'node:fs'
import { EventEmitter } from 'node:events'
import { SessionStore, Blobs } from './log.js'
import { Tools } from './tools.js'
import { checkRequest, newToken, tokenMatches } from './guard.js'
import { env, fail, readJson, readJsonFile } from './util.js'
import { loadPlugins } from './plugins.js'
import { coreRoutes } from './routes.js'
import { compileRoute, newRecord } from './router.js'

/** Event kinds a UI may post: namespaced, same alphabet as log kinds. */
const KIND_RE = /^[a-z][a-z0-9-]*\.[a-z][\w.:-]*$/

/** Reported to plugins as `k.kernelVersion` and by GET /hello. */
export const KERNEL_VERSION = '1.0.0'
/** Route prefixes owned by the kernel; a plugin cannot use these as its id. */
const RESERVED = new Set([
  'sessions',
  'approvals',
  'blobs',
  'stream',
  'hello',
  'contributions',
  'config',
  'assets',
])

/**
 * Create and start a kernel (recovers interrupted sessions and loads plugins).
 *
 * @param {{root?: string, home?: string, config?: object, configPath?: string, host?: object,
 *   pluginDirs?: string[]}} [options]
 *   configPath = file the /config routes write (none: configuration is read-only)
 *   host = the kernel host (kernel/host.js), which can restart the kernel
 *   root = project directory, home = data directory (default `<root>/harness-data` or $HARNESS_HOME),
 *   config = contents of harness.config.json (read from root when omitted)
 * @returns {Promise<Kernel>}
 */
export async function createKernel({
  root = process.cwd(),
  home,
  config,
  configPath,
  host,
  pluginDirs,
} = {}) {
  root = path.resolve(root)
  home = path.resolve(home || env('HARNESS_HOME') || path.join(root, 'harness-data'))
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  config ||= readJsonFile(path.join(root, 'harness.config.json'), {})
  const k = new Kernel({ root, home, config, pluginDirs })
  k.configPath = configPath || null
  k.host = host || null
  await k.start()
  return k
}

/** The kernel object. Create it with createKernel(). */
class Kernel {
  /**
   * @param {{root: string, home: string, config: object, pluginDirs?: string[]}} options
   */
  constructor({ root, home, config, pluginDirs }) {
    this.root = root
    this.home = home
    this.config = config
    this.pluginDirs = pluginDirs || [
      path.join(root, 'plugins'),
      ...(config.pluginDirs || []).map((d) => path.resolve(root, d)),
    ]
    this.token = newToken() // regenerated on every start; handed to same-origin pages by GET /hello
    this.store = new SessionStore({ dir: path.join(home, 'sessions') })
    this.blobs = new Blobs(path.join(home, 'blobs'))
    this.tools = new Tools(this)
    this.services = new Map()
    this.routes = []
    this.rootHandlers = []
    this.contexts = []
    this.contributions = [] // { plugin, point, data }
    this.assetDirs = new Map() // plugin -> abs dir
    this.lifecycle = new Map() // name -> [{plugin, fn}]
    this.subs = [] // { kind, fn, plugin }
    this.effective = new Map() // plugin id -> () => effective config
    this.userKinds = new Map() // kind -> { plugin, validate } (accepted by POST /sessions/:id/events)
    this.ephemeral = new EventEmitter().setMaxListeners(0)
    this.plugins = new Map() // id -> { manifest, status, error, contributions }
    this.stoppers = []
    /** Log a line prefixed with [kernel]. */
    this.log = (...a) => console.log('[kernel]', ...a)
    for (const r of coreRoutes(this)) {
      this.routes.push(r)
    }
  }

  /** Recover interrupted sessions, start event dispatch and load the plugins. */
  async start() {
    this.recover()
    this.store.on('event', (ev) => this._dispatchEvent(ev))
    await loadPlugins(this)
  }

  /** Run every registered stop callback (newest first); errors are logged, not thrown. */
  async stop() {
    for (const fn of this.stoppers.reverse()) {
      try {
        await fn()
      } catch (e) {
        this.log('stop error', e.message)
      }
    }
  }

  /**
   * Sessions that were mid-flight when the process died can never finish: close their dangling
   * tool calls with an `interrupted` result.
   */
  recover() {
    for (const s of this.store.sessions.values()) {
      const open = new Map()
      for (const e of s.events) {
        if (e.kind === 'tool_call') {
          open.set(e.payload.call_id, e)
        }
        if (e.kind === 'tool_result') {
          open.delete(e.payload.call_id)
        }
      }
      for (const id of open.keys()) {
        s.append('tool_result', {
          call_id: id,
          ok: false,
          interrupted: true,
          content: 'Interrupted: the server restarted before this finished.',
        })
      }
    }
  }

  /**
   * Deliver a persisted event to matching plugin subscribers (each in its own tick, errors isolated).
   *
   * @param {object} ev
   */
  _dispatchEvent(ev) {
    for (const sub of this.subs) {
      if (sub.kind !== '*' && sub.kind !== ev.kind) {
        continue
      }
      setImmediate(async () => {
        try {
          await sub.fn(ev)
        } catch (e) {
          this.log(`subscriber of "${sub.plugin}" failed on ${ev.kind}: ${e.message}`)
        }
      })
    }
  }

  /**
   * Emit an ephemeral event (not persisted): live deltas, progress, run state.
   *
   * @param {string} session
   * @param {string} type
   * @param {object} [data]
   */
  emit(session, type, data = {}) {
    this.ephemeral.emit('e', { session, type, data, ts: Date.now() / 1000 })
  }

  /**
   * Run every plugin handler registered for a lifecycle hook (e.g. "session.deleted").
   *
   * @param {string} name
   * @param {...any} args
   */
  async runLifecycle(name, ...args) {
    for (const h of this.lifecycle.get(name) || []) {
      try {
        await h.fn(...args)
      } catch (e) {
        this.log(`lifecycle ${name} of "${h.plugin}" failed: ${e.message}`)
      }
    }
  }

  /**
   * Gather the context blocks plugins added with `k.context.add`, ordered by `order`.
   *
   * @param {string} session
   * @param {{tools?: boolean}} [opts]  false omits blocks that only make sense with tools
   * @returns {{id: string, text: string}[]}
   */
  collectContext(session, { tools = true } = {}) {
    return this.contexts
      .filter((c) => tools || !c.requiresTools)
      .sort((a, b) => (a.order ?? 100) - (b.order ?? 100))
      .map((c) => ({ id: c.id, text: c.system(session) }))
  }

  /**
   * Register an event kind that UIs may append with POST /sessions/:id/events.
   *
   * @param {string} pluginId  owner; the kind must be namespaced "<pluginId>.<name>"
   * @param {string} kind
   * @param {Function} [validate]  `(payload) => void`, throws to reject
   * @throws {Error} on a bad or already-owned kind
   */
  acceptUserKind(pluginId, kind, validate) {
    if (typeof kind !== 'string' || !kind.startsWith(pluginId + '.') || !KIND_RE.test(kind)) {
      throw new Error(`user event kind "${kind}" must look like "${pluginId}.<name>"`)
    }
    const owner = this.userKinds.get(kind)
    if (owner && owner.plugin !== pluginId) {
      throw new Error(`user event kind "${kind}" is already accepted by "${owner.plugin}"`)
    }
    this.userKinds.set(kind, { plugin: pluginId, validate })
  }

  /**
   * Build the object a plugin receives (`k`). Every call is recorded in `rec` so GET /hello can
   * list what each plugin actually uses (and a test can check that against its README).
   *
   * @param {string} pluginId
   * @param {{manifest?: object, rec?: object, config?: object}} [opts]
   * @returns {object} frozen API object (see docs/PLUGIN_CONTRACT.md)
   */
  api(pluginId, { manifest = {}, rec = newRecord(), config = {} } = {}) {
    const kernel = this
    const dataDir = path.join(this.home, 'plugins', pluginId)
    const perms = new Set(manifest.permissions || [])
    /** Remember (once) that the plugin used something, for GET /hello and the docs test. */
    const note = (list, v) => {
      if (!list.includes(v)) {
        list.push(v)
      }
    }
    return Object.freeze({
      id: pluginId,
      kernelVersion: KERNEL_VERSION,
      config,
      root: this.root,
      home: this.home,
      /** Private data directory of the plugin (created on first use, mode 0700). */
      get dataDir() {
        fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 })
        return dataDir
      },
      env,
      log: {
        /** Append an event to a session; the plugin id is the default actor. */
        append: (session, kind, payload, opts) => {
          const s = kernel.store.open(session)
          if (!s) {
            throw new Error(`no such session "${session}"`)
          }
          note(rec.logKinds, kind)
          return s.append(kind, payload, { actor: opts?.actor || pluginId })
        },
        /** Own events after `opts.since`, optionally filtered by `opts.kinds`. */
        read: (session, opts) => kernel.store.open(session)?.read(opts) ?? [],
        /** All events along the session's branch (includes a fork's parent prefix). */
        readAll: (session) => kernel.store.open(session)?.readAll() ?? [],
        /** Newest event of a kind, or null. */
        latest: (session, kind) => kernel.store.open(session)?.latest(kind) ?? null,
        /** Create a session. */
        create: (opts) => kernel.store.create({ ...opts, actor: pluginId }),
        /** Find a session object by id. */
        open: (id) => kernel.store.open(id),
        /** Summaries of all sessions. */
        list: () => kernel.store.list(),
        /** Fork a session at an event. */
        fork: (id, at, opts) => kernel.store.fork(id, at, opts),
        blobs: kernel.blobs,
      },
      events: {
        /**
         * Subscribe to persisted events of a kind (or "*"). Returns an unsubscribe function.
         */
        on(kind, fn) {
          note(rec.subscribes, kind)
          const sub = { kind, fn, plugin: pluginId }
          kernel.subs.push(sub)
          return () => {
            kernel.subs = kernel.subs.filter((x) => x !== sub)
          }
        },
        /** Emit an ephemeral event (not persisted, not in context): live deltas, progress, run state. */
        emit: (session, type, data) => {
          note(rec.emits, type)
          kernel.emit(session, type, data)
        },
        /**
         * Accept events of `kind` posted by a UI (`POST /api/sessions/:id/events`). The kind must
         * start with "<plugin id>." and only one plugin may own it. `validate(payload)` may throw
         * to reject a payload (the error message is returned to the client as a 400).
         */
        acceptUser: (kind, opts = {}) => {
          kernel.acceptUserKind(pluginId, kind, opts.validate)
          note(rec.userEvents, kind)
        },
        /** Listen to every ephemeral event. Returns an unsubscribe function. */
        onEphemeral: (fn) => {
          kernel.ephemeral.on('e', fn)
          return () => kernel.ephemeral.off('e', fn)
        },
      },
      tools: {
        /** Register a tool owned by this plugin. */
        register: (spec) => {
          note(rec.tools, spec.name)
          return kernel.tools.register(spec, pluginId)
        },
        /** List all registered tools. */
        list: () => kernel.tools.list(),
        /** Run a tool call through the full dispatcher (policies and approvals apply). */
        dispatch: (session, call, opts) =>
          kernel.tools.dispatch(session, call, { actor: pluginId, ...opts }),
      },
      policy: {
        /** Add a policy to the tool dispatcher's chain. */
        add: (p) => {
          note(rec.policies, p.id)
          kernel.tools.addPolicy(p, pluginId)
        },
      },
      context: {
        /** Add a context block `{id, system(session), order?, requiresTools?}`. */
        add: (c) => {
          if (!c?.id || typeof c.system !== 'function') {
            throw new Error('context needs {id, system(session)}')
          }
          note(rec.context, c.id)
          kernel.contexts.push({ ...c, plugin: pluginId })
        },
        /** Collect all context blocks for a session. */
        collect: (session, opts) => kernel.collectContext(session, opts),
      },
      services: {
        /** Publish a service under a name (one provider per name). */
        provide: (name, impl) => {
          if (kernel.services.has(name)) {
            throw new Error(
              `service "${name}" is already provided by "${kernel.services.get(name).plugin}"`,
            )
          }
          note(rec.provides, name)
          kernel.services.set(name, { impl, plugin: pluginId })
        },
        /** Get a service or throw when it is not available. */
        get: (name) => {
          const s = kernel.services.get(name)
          if (!s) {
            throw new Error(`service "${name}" is not available (plugin "${pluginId}" needs it)`)
          }
          note(rec.uses, name)
          return s.impl
        },
        has: (name) => kernel.services.has(name),
        /** Get a service, or null when it is not available. */
        optional: (name) => {
          const s = kernel.services.get(name)
          if (s) {
            note(rec.uses, name)
          }
          return s?.impl ?? null
        },
      },
      http: {
        /**
         * Add an HTTP route, mounted at /api/<pluginId><path>.
         * `opts.auth` (or a string): 'token' (default for non-GET) | 'query' | 'none'.
         */
        route: (method, p, handler, opts = {}) => {
          const auth = typeof opts === 'string' ? opts : opts.auth
          if (auth && !['token', 'query', 'none'].includes(auth)) {
            throw new Error(`invalid auth "${auth}"`)
          }
          if (RESERVED.has(pluginId)) {
            throw new Error(`plugin id "${pluginId}" is reserved`)
          }
          const full = `/${pluginId}${p}`
          note(rec.routes, `${method.toUpperCase()} /api${full}`)
          kernel.routes.push(compileRoute(method, full, handler, auth, pluginId))
        },
        /** Serve the web app itself at "/" (standalone server only); needs permission http:root. */
        mountRoot: (handler) => {
          if (!perms.has('http:root')) {
            throw new Error(`plugin "${pluginId}" needs permission "http:root" in plugin.json`)
          }
          note(rec.routes, 'ROOT /')
          kernel.rootHandlers.push(handler)
        },
      },
      /** Expose a directory of read-only static files for the plugin's browser modules: /api/assets/<id>/... */
      assets(relDir) {
        const abs = path.resolve(manifest.dir || '.', relDir)
        kernel.assetDirs.set(pluginId, abs)
        note(rec.contributes, `assets:${relDir}`)
      },
      /** Declare an extension-point contribution (e.g. 'ui.renderer'), listed by GET /contributions. */
      contribute: (point, data) => {
        note(rec.contributes, point)
        kernel.contributions.push({ plugin: pluginId, point, data })
      },
      lifecycle: {
        /** Register a handler for a lifecycle hook (e.g. "session.deleted"). */
        on: (name, fn) => {
          note(rec.lifecycle, name)
          const l = kernel.lifecycle.get(name) || []
          l.push({ plugin: pluginId, fn })
          kernel.lifecycle.set(name, l)
        },
      },
      /** Register a callback that runs when the kernel stops. */
      onStop: (fn) => kernel.stoppers.push(fn),
      settings: {
        /**
         * Report the config the plugin actually runs with (defaults and env applied), shown by the
         * configuration editor as placeholders and as the starting point of "Edit as JSON".
         * `fn` returns a plain object (or pass the object itself).
         */
        effective: (fn) => kernel.effective.set(pluginId, fn),
      },
      /** Log a line prefixed with the plugin id. */
      logger: (...a) => console.log(`[${pluginId}]`, ...a),
    })
  }

  /**
   * Connect-style request handler for the HTTP API. Mount it at /api (Vite middleware or
   * kernel/serve.js).
   *
   * @returns {(req: object, res: object, next?: Function) => Promise<void>}
   */
  get handler() {
    /** Check the request, match a route, verify the token and run the handler. */
    return async (req, res, next) => {
      const g = checkRequest(req)
      if (!g.ok) {
        return fail(res, 403, g.reason)
      }
      const u = new URL(req.url, 'http://x')
      for (const r of this.routes) {
        if (r.method !== req.method) {
          continue
        }
        const m = r.re.exec(u.pathname)
        if (!m) {
          continue
        }
        const auth = r.auth || (req.method === 'GET' ? 'none' : 'token')
        if (auth !== 'none') {
          const given =
            req.headers['x-harness-token'] || (auth === 'query' ? u.searchParams.get('token') : '')
          if (!tokenMatches(this.token, given)) {
            return fail(res, 403, 'Invalid or missing token (reload the page)')
          }
        }
        const params = {}
        r.keys.forEach((key, i) => (params[key] = decodeURIComponent(m[i + 1])))
        try {
          return await r.handler(req, res, {
            params,
            query: u.searchParams,
            /** Parse the JSON request body. */
            json: () => readJson(req),
            kernel: this,
          })
        } catch (e) {
          if (!res.headersSent) {
            return fail(res, e.status || 500, e.message)
          }
          return res.end()
        }
      }
      next?.()
    }
  }
}
