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
import { SessionStore, Blobs, isTrustedGrant } from './log.js'
import { Tools } from './tools.js'
import { checkRequest } from './guard.js'
import { createAuth, tokenMatches } from './auth.js'
import { containedDir, env, fail, readJson } from './util.js'
import { defaultConfigPath, readConfig } from './configfile.js'
import { loadPlugins } from './plugins.js'
import { envFilePath } from './settings.js'
import { coreRoutes } from './routes.js'
import { compileRoute, newRecord } from './router.js'
import { Capabilities } from './caps.js'
import { createLogger, redact } from './logger.js'
import { describeError } from './errors.js'
import { startNetProxy } from './netproxy.js'
import { PluginHosts } from './hosts.js'

/**
 * Event kinds only the kernel writes (no plugin, whatever it declares): approvals are the source of
 * "always allow" grants, so a plugin writing one could approve itself (finding C). A plugin asks
 * for a grant with k.approvals.grant instead.
 */
export const KERNEL_KINDS = new Set(['session', 'approval', 'approval_request'])
/**
 * Kinds policies and the model trust as user input or history: a plugin writes them only when it
 * lists the kind literally in capabilities.events.append (and, outside the kernel process, the
 * operator grants it). See Capabilities.strict.
 */
export const TRUSTED_KINDS = new Set(['user', 'assistant', 'tool_call', 'tool_result', 'llm_call'])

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
  'plugins',
  'logs',
])

/**
 * Create and start a kernel (recovers interrupted sessions and loads plugins).
 *
 * @param {{root?: string, home?: string, config?: object, configPath?: string, envPath?: string,
 *   host?: object, auth?: object,
 *   pluginDirs?: string[]}} [options]
 *   auth = sign-in state from kernel/auth.js createAuth (default: the host's, else a random token)
 *   configPath = file the /config routes write (none: configuration is read-only)
 *   envPath = the env file (default `<home>/harness.env`)
 *   host = the kernel host (kernel/host.js), which can restart the kernel
 *   root = project directory, home = data directory (default `<root>/harness-data` or $HARNESS_HOME),
 *   config = contents of the config file (harness.config.yaml or .json in root when omitted)
 * @returns {Promise<Kernel>}
 */
export async function createKernel({
  root = process.cwd(),
  home,
  config,
  configPath,
  envPath,
  host,
  pluginDirs,
  auth,
} = {}) {
  root = path.resolve(root)
  home = path.resolve(home || env('HARNESS_HOME') || path.join(root, 'harness-data'))
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  config ||= readConfig(defaultConfigPath(root), {})
  // sign-in state: the host's (token file, survives in-process restarts) or a fresh in-memory one
  const k = new Kernel({ root, home, config, pluginDirs, auth: auth || host?.auth })
  k.configPath = configPath || null
  k.envPath = envPath || envFilePath(home)
  k.host = host || null
  await k.start()
  return k
}

/** The kernel object. Create it with createKernel(). */
class Kernel {
  /**
   * @param {{root: string, home: string, config: object, pluginDirs?: string[], auth?: object}} options
   */
  constructor({ root, home, config, pluginDirs, auth }) {
    this.root = root
    this.home = home
    this.config = config
    this.pluginDirs = pluginDirs || [
      path.join(root, 'plugins'),
      ...(config.pluginDirs || []).map((d) => path.resolve(root, d)),
    ]
    this.pluginDirs = [...new Set(this.pluginDirs)]
    // <root>/plugins is scanned by default; a missing one is normal (only configured dirs warn)
    this.defaultPluginDir = pluginDirs ? null : path.join(root, 'plugins')
    // API token: x-harness-token header (scripts, tests) or the sign-in cookie (browsers, kernel/auth.js)
    this.auth = auth || createAuth()
    this.token = this.auth.token
    /** Ports the API is reached on (the egress proxy refuses them); see listenPorts(). */
    this.seenPorts = new Set()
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
    this.onConfig = new Map() // plugin id -> (config) => apply settings without a restart
    this.userKinds = new Map() // kind -> { plugin, validate } (accepted by POST /sessions/:id/events)
    this.ephemeral = new EventEmitter().setMaxListeners(0)
    this.plugins = new Map() // id -> { manifest, status, error, contributions }
    this.stoppers = []
    /** Log a line prefixed with [kernel]. */
    this.logger = createLogger({
      level: env('HARNESS_LOG_LEVEL') || config.log?.level || 'info',
      dir: config.log?.file === false ? null : path.join(home, 'logs'),
      console: config.log?.console ?? (config.log?.stderr === false ? false : 'stdout'),
      detailLevel: env('HARNESS_KERNEL_LOG_LEVEL') || config.log?.kernelLevel || 'debug',
      detailFile: config.log?.kernelFile !== false,
    })
    this.log = this.logger.scope('kernel')
    this.log.debug('kernel starting', {
      version: KERNEL_VERSION,
      node: process.version,
      pid: process.pid,
      root,
      home,
      logs: this.logger.file,
      kernelLog: this.logger.kernelFile,
    })
    this.log.debug('plugin dirs', { dirs: this.pluginDirs })
    this.log.debug('config', redact(config))
    this.caps = new Capabilities(config.capabilities || {}, (line) => this.log.warn(line))
    for (const r of coreRoutes(this)) {
      this.routes.push(r)
    }
  }

  /** Recover interrupted sessions, start event dispatch and load the plugins. */
  async start() {
    const t0 = Date.now()
    this.log.debug('sessions loaded', { count: this.store.sessions.size })
    this.recover()
    this.store.on('event', (ev) => this._dispatchEvent(ev))
    this.netproxy = await startNetProxy(this)
    this.log.debug('net proxy started', {
      port: this.netproxy.port,
      allowPrivate: !!this.config.capabilities?.netAllowPrivate,
    })
    this.stoppers.unshift(() => this.netproxy.close())
    this.hosts = new PluginHosts(this)
    await loadPlugins(this)
    const by = (st) =>
      [...this.plugins.values()].filter((p) => p.status === st).map((p) => p.manifest.id)
    const failed = by('failed')
    this.log[failed.length ? 'warn' : 'info'](
      `kernel ${KERNEL_VERSION} started in ${Date.now() - t0} ms: ${by('loaded').length} plugins loaded` +
        (failed.length ? `, ${failed.length} failed (${failed.join(', ')})` : '') +
        `; logs in ${this.logger.file ? path.dirname(this.logger.file) : '(no files)'}`,
    )
    this.log.debug('kernel started', {
      ms: Date.now() - t0,
      tools: this.tools.list().length,
      services: [...this.services.keys()],
      routes: this.routes.length,
      contributions: this.contributions.length,
    })
  }

  /** Run every registered stop callback (newest first); errors are logged, not thrown. */
  async stop() {
    this.log.info('kernel stopping', { stoppers: this.stoppers.length })
    for (const fn of this.stoppers.reverse()) {
      try {
        await fn()
      } catch (e) {
        this.log.error('a stop callback failed', e)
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
      if (open.size) {
        this.log.info('closing interrupted tool calls', { session: s.id, calls: [...open.keys()] })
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
          this.log.error(`subscriber of "${sub.plugin}" failed on ${ev.kind} (seq ${ev.seq})`, e)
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
        this.log.error(`lifecycle hook ${name} of "${h.plugin}" failed`, e)
      }
    }
  }

  /**
   * Gather the context blocks plugins added with `k.context.add`, ordered by `order`.
   *
   * @param {string} session
   * @param {{tools?: boolean}} [opts]  false omits blocks that only make sense with tools
   * @returns {{id: string, plugin: string, text: string}[]}
   */
  async collectContext(session, { tools = true } = {}) {
    const list = this.contexts
      .filter((c) => tools || !c.requiresTools)
      .sort((a, b) => (a.order ?? 100) - (b.order ?? 100))
    return Promise.all(
      list.map(async (c) => {
        try {
          return { id: c.id, plugin: c.plugin, text: await c.system(session) }
        } catch (e) {
          this.log.error(`context block "${c.id}" of "${c.plugin}" failed; it is left out`, e)
          return { id: c.id, plugin: c.plugin, text: '' }
        }
      }),
    )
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
    /** Check a use against the plugin's declared capabilities (throws when denied). */
    const gate = (cap, value) => kernel.caps.gate(pluginId, manifest, cap, value)
    /** Check a sensitive use: explicit entry; operator grant outside the kernel process. */
    const strict = (cap, value, opts) =>
      kernel.caps.strict(pluginId, manifest, cap, value, {
        inproc: (manifest.mode || 'inproc') === 'inproc',
        ...opts,
      })
    /**
     * The actor recorded for an event or tool call of this plugin: its own id, or another name it
     * may act as (capabilities.events.actor, literal). Policies key off the actor (finding D).
     */
    const actorFor = (claimed) => {
      if (claimed === undefined || claimed === null || claimed === '' || claimed === pluginId) {
        return pluginId
      }
      strict('events.actor', String(claimed))
      return String(claimed)
    }
    /** Remember (once) that the plugin used something, for GET /hello and the docs test. */
    const note = (list, v) => {
      if (!list.includes(v)) {
        list.push(v)
      }
    }
    const plog = kernel.logger.scope(pluginId)
    /** Log one registration (kernel.log; debug). */
    const reg = (what, fields) =>
      plog.debug(
        `registers ${what}`,
        Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)),
      )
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
      /** Read an environment variable; only names declared in `capabilities.secrets` (when declared). */
      env: (name) => {
        gate('secrets', name)
        return env(name)
      },
      log: {
        /**
         * Append an event to a session. The actor is the plugin id unless `opts.actor` names one the
         * plugin may act as; `origin` (the writing plugin) is always stamped by the kernel.
         */
        append: (session, kind, payload, opts) => {
          const s = kernel.store.open(session)
          if (!s) {
            throw new Error(`no such session "${session}"`)
          }
          if (KERNEL_KINDS.has(kind)) {
            const hint = kind === 'approval' ? ' (use k.approvals.grant)' : ''
            throw new Error(`event kind "${kind}" is written by the kernel only${hint}`)
          }
          gate('events.append', kind)
          if (TRUSTED_KINDS.has(kind)) {
            strict('events.append', kind)
          }
          note(rec.logKinds, kind)
          return s.append(kind, payload, { actor: actorFor(opts?.actor), origin: pluginId })
        },
        /** Own events after `opts.since`, optionally filtered by `opts.kinds`. */
        read: (session, opts) => {
          gate('sessions', 'read')
          return kernel.store.open(session)?.read(opts) ?? []
        },
        /** All events along the session's branch (includes a fork's parent prefix). */
        readAll: (session) => {
          gate('sessions', 'read')
          return kernel.store.open(session)?.readAll() ?? []
        },
        /** Newest event of a kind, or null. */
        latest: (session, kind) => {
          gate('sessions', 'read')
          return kernel.store.open(session)?.latest(kind) ?? null
        },
        /** Create a session. */
        create: (opts) => {
          gate('sessions', 'create')
          return kernel.store.create({ ...opts, actor: pluginId })
        },
        /** Find a session object by id. */
        open: (id) => {
          gate('sessions', 'read')
          return kernel.store.open(id)
        },
        /** Summaries of all sessions. */
        list: () => {
          gate('sessions', 'read')
          return kernel.store.list()
        },
        /** Fork a session at an event. */
        fork: (id, at, opts) => {
          gate('sessions', 'fork')
          return kernel.store.fork(id, at, opts)
        },
        blobs: kernel.blobs,
      },
      events: {
        /**
         * Subscribe to persisted events of a kind (or "*"). Returns an unsubscribe function.
         */
        on(kind, fn) {
          gate('events.subscribe', kind)
          note(rec.subscribes, kind)
          reg('subscription', { kind })
          const sub = { kind, fn, plugin: pluginId }
          kernel.subs.push(sub)
          return () => {
            kernel.subs = kernel.subs.filter((x) => x !== sub)
          }
        },
        /** Emit an ephemeral event (not persisted, not in context): live deltas, progress, run state. */
        emit: (session, type, data) => {
          gate('events.emit', type)
          note(rec.emits, type)
          kernel.emit(session, type, data)
        },
        /**
         * Accept events of `kind` posted by a UI (`POST /api/sessions/:id/events`). The kind must
         * start with "<plugin id>." and only one plugin may own it. `validate(payload)` may throw
         * to reject a payload (the error message is returned to the client as a 400).
         */
        acceptUser: (kind, opts = {}) => {
          gate('events.user', kind)
          kernel.acceptUserKind(pluginId, kind, opts.validate)
          reg('user event kind', { kind })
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
          gate('tools.register', spec.name)
          note(rec.tools, spec.name)
          reg('tool', { name: spec.name, tier: spec.tier })
          return kernel.tools.register(spec, pluginId)
        },
        /** List all registered tools. */
        list: () => kernel.tools.list(),
        /** Run a tool call through the full dispatcher (policies and approvals apply). */
        dispatch: (session, call, opts) => {
          gate('tools.dispatch', call?.name)
          // only these options pass: `caller` is the real plugin (private tools check it) and the
          // actor is one the plugin may act as (policies check it)
          return kernel.tools.dispatch(session, call, {
            signal: opts?.signal,
            meta: opts?.meta && typeof opts.meta === 'object' ? opts.meta : undefined,
            actor: actorFor(opts?.actor),
            caller: pluginId,
          })
        },
      },
      approvals: {
        /**
         * "Always allow" one tool in a session this plugin created (e.g. sandbox-console's own
         * console session: typing a command there is the user's approval). The kernel writes the
         * `approval` event (actor "kernel", payload.by = this plugin); policies honour only grants
         * written by the kernel. Needs capabilities.approvals.grant (glob list, explicit; an
         * operator grant outside the kernel process). Returns the event, or null when that tool is
         * already granted.
         *
         * @param {string} session
         * @param {{tool: string, reason?: string}} grant
         * @returns {object|null}
         */
        grant: (session, { tool, reason = '' } = {}) => {
          const s = kernel.store.open(session)
          if (!s) {
            throw new Error(`no such session "${session}"`)
          }
          if (typeof tool !== 'string' || !tool) {
            throw new Error('approvals.grant needs {tool}')
          }
          strict('approvals.grant', tool, { literal: false })
          if (s.header?.actor !== pluginId) {
            throw new Error(`approvals.grant: session "${session}" was not created by ${pluginId}`)
          }
          if (s.readAll().some((e) => isTrustedGrant(e) && e.payload.tool === tool)) {
            return null
          }
          return s.append(
            'approval',
            {
              call_id: null,
              granted: true,
              remember: true,
              tool,
              by: pluginId,
              reason: String(reason).slice(0, 500),
            },
            { actor: 'kernel' },
          )
        },
      },
      policy: {
        /** Add a policy to the tool dispatcher's chain. */
        add: (p) => {
          gate('policy')
          note(rec.policies, p.id)
          reg('policy', { id: p.id })
          kernel.tools.addPolicy(p, pluginId)
        },
      },
      context: {
        /** Add a context block `{id, system(session), order?, requiresTools?}`. */
        add: (c) => {
          if (!c?.id || typeof c.system !== 'function') {
            throw new Error('context needs {id, system(session)}')
          }
          gate('context')
          note(rec.context, c.id)
          reg('context block', { id: c.id, order: c.order })
          kernel.contexts.push({ ...c, plugin: pluginId })
        },
        /** Collect all context blocks for a session. */
        collect: (session, opts) => kernel.collectContext(session, opts),
        /** List the registered context blocks `{id, plugin, order, requiresTools}` (not evaluated). */
        list: () =>
          kernel.contexts.map((c) => ({
            id: c.id,
            plugin: c.plugin,
            order: c.order ?? 100,
            requiresTools: !!c.requiresTools,
          })),
      },
      services: {
        /** Publish a service under a name (one provider per name). */
        provide: (name, impl) => {
          if (kernel.services.has(name)) {
            throw new Error(
              `service "${name}" is already provided by "${kernel.services.get(name).plugin}"`,
            )
          }
          gate('services.provide', name)
          note(rec.provides, name)
          reg('service', { name })
          kernel.services.set(name, { impl, plugin: pluginId })
        },
        /** Get a service or throw when it is not available. */
        get: (name) => {
          const s = kernel.services.get(name)
          if (!s) {
            throw new Error(`service "${name}" is not available (plugin "${pluginId}" needs it)`)
          }
          gate('services.use', name)
          note(rec.uses, name)
          return s.impl
        },
        has: (name) => kernel.services.has(name),
        /** Get a service, or null when it is not available. */
        optional: (name) => {
          const s = kernel.services.get(name)
          if (s) {
            gate('services.use', name)
            note(rec.uses, name)
          }
          return s?.impl ?? null
        },
      },
      http: {
        /**
         * Add an HTTP route, mounted at /api/<pluginId><path>.
         * `opts.auth` (or a string): 'token' (default, every method: header or sign-in cookie) |
         * 'query' (also `?token=`; avoid: URLs leak) | 'none' (public: think twice).
         */
        route: (method, p, handler, opts = {}) => {
          const auth = typeof opts === 'string' ? opts : opts?.auth
          if (auth && !['token', 'query', 'none'].includes(auth)) {
            throw new Error(`invalid auth "${auth}"`)
          }
          if (RESERVED.has(pluginId)) {
            throw new Error(`plugin id "${pluginId}" is reserved`)
          }
          gate('http.routes')
          const full = `/${pluginId}${p}`
          note(rec.routes, `${method.toUpperCase()} /api${full}`)
          reg('route', { route: `${method.toUpperCase()} /api${full}`, auth: auth || 'default' })
          kernel.routes.push(compileRoute(method, full, handler, auth, pluginId))
        },
        /** Serve the web app itself at "/" (standalone server only); needs permission http:root. */
        mountRoot: (handler) => {
          gate('http.root')
          note(rec.routes, 'ROOT /')
          reg('root handler', {})
          kernel.rootHandlers.push(handler)
        },
      },
      /** Expose a directory of read-only static files for the plugin's browser modules: /api/assets/<id>/... */
      assets(relDir) {
        gate('assets')
        const abs = containedDir(manifest.dir || '.', relDir)
        kernel.assetDirs.set(pluginId, abs)
        note(rec.contributes, `assets:${relDir}`)
        reg('assets', { dir: abs })
      },
      /** Declare an extension-point contribution (e.g. 'ui.renderer'), listed by GET /contributions. */
      contribute: (point, data) => {
        gate('contribute', point)
        note(rec.contributes, point)
        reg('contribution', {
          point,
          ...(data?.id ? { id: data.id } : {}),
          ...(data?.kind ? { kind: data.kind } : {}),
        })
        kernel.contributions.push({ plugin: pluginId, point, data })
      },
      lifecycle: {
        /** Register a handler for a lifecycle hook (e.g. "session.deleted"). */
        on: (name, fn) => {
          gate('lifecycle', name)
          note(rec.lifecycle, name)
          reg('lifecycle hook', { name })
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
        /**
         * Apply a saved config without a kernel restart. Called with the plugin's new config when
         * every changed field declares `apply: 'live'` or `'sandbox'`; otherwise a restart is
         * needed as usual. May be async; a throw falls back to "restart needed".
         */
        onChange: (fn) => kernel.onConfig.set(pluginId, fn),
      },
      /** Log a line prefixed with the plugin id. */
      logger: kernel.logger.scope(pluginId),
    })
  }

  /**
   * Why a request is not authenticated, or null when it is: the token in `x-harness-token`, in
   * `?token=` (routes with auth 'query'), or the sign-in cookie. A cookie is sent by the browser on
   * its own, so a state-changing request must also carry `x-harness-request: 1`, which a form or
   * a plain link cannot set.
   *
   * @param {import('node:http').IncomingMessage} req
   * @param {URL} u
   * @param {'token'|'query'} auth
   * @returns {string|null}
   */
  authenticate(req, u, auth) {
    if (tokenMatches(this.token, req.headers['x-harness-token'])) {
      return null
    }
    if (auth === 'query' && tokenMatches(this.token, u.searchParams.get('token'))) {
      return null
    }
    if (this.auth.fromCookie(req)) {
      const safe = req.method === 'GET' || req.method === 'HEAD'
      return safe || req.headers['x-harness-request'] === '1'
        ? null
        : 'Missing header x-harness-request: 1'
    }
    return 'Not signed in: open the login link printed when the harness started, or run `npm run login`.'
  }

  /**
   * Ports the API is reachable on: those the server registered with the host (serve.js, Vite)
   * plus every local port a request arrived on.
   *
   * @returns {Set<number>}
   */
  listenPorts() {
    return new Set([...(this.host?.ports || []), ...this.seenPorts])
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
      if (req.socket?.localPort) {
        this.seenPorts.add(req.socket.localPort)
      }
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
        // every route needs the token unless it opts out with auth 'none' (GETs too: they read logs)
        const auth = r.auth || 'token'
        if (auth !== 'none') {
          const denied = this.authenticate(req, u, auth)
          if (denied) {
            return fail(res, 403, denied)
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
          const status = e.status || 500
          const d = describeError(e)
          const say = status >= 500 ? this.log.error : this.log.warn
          say(
            `${req.method} ${u.pathname} -> ${status} (route of ${r.plugin || 'kernel'})`,
            status >= 500 ? e : d.message,
          )
          if (!res.headersSent) {
            return fail(res, status, d.hint ? `${d.message} — ${d.hint}` : d.message)
          }
          return res.end()
        }
      }
      next?.()
    }
  }
}
