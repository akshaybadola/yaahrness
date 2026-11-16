// The kernel: log + bus + tool dispatcher + plugin loader + HTTP/SSE API. Nothing else.
// Everything users see or the agent does is a plugin (see docs/PLUGIN_CONTRACT.md).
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

export const KERNEL_VERSION = '1.0.0'
const RESERVED = new Set(['sessions', 'approvals', 'blobs', 'stream', 'hello', 'contributions', 'assets'])

export async function createKernel({ root = process.cwd(), home, config, pluginDirs } = {}) {
  root = path.resolve(root)
  home = path.resolve(home || env('HARNESS_HOME') || path.join(root, 'harness-data'))
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  config ||= readJsonFile(path.join(root, 'harness.config.json'), {})
  const k = new Kernel({ root, home, config, pluginDirs })
  await k.start()
  return k
}

class Kernel {
  constructor({ root, home, config, pluginDirs }) {
    this.root = root
    this.home = home
    this.config = config
    this.pluginDirs = pluginDirs || [path.join(root, 'plugins'), ...(config.pluginDirs || []).map((d) => path.resolve(root, d))]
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
    this.ephemeral = new EventEmitter().setMaxListeners(0)
    this.plugins = new Map() // id -> { manifest, status, error, contributions }
    this.stoppers = []
    this.log = (...a) => console.log('[kernel]', ...a)
    for (const r of coreRoutes(this)) this.routes.push(r)
  }

  async start() {
    this.recover()
    this.store.on('event', (ev) => this._dispatchEvent(ev))
    await loadPlugins(this)
  }

  async stop() {
    for (const fn of this.stoppers.reverse()) { try { await fn() } catch (e) { this.log('stop error', e.message) } }
  }

  // Sessions that were mid-flight when the process died can never finish: close their dangling calls.
  recover() {
    for (const s of this.store.sessions.values()) {
      const open = new Map()
      for (const e of s.events) {
        if (e.kind === 'tool_call') open.set(e.payload.call_id, e)
        if (e.kind === 'tool_result') open.delete(e.payload.call_id)
      }
      for (const id of open.keys()) {
        s.append('tool_result', { call_id: id, ok: false, interrupted: true, content: 'Interrupted: the server restarted before this finished.' })
      }
    }
  }

  _dispatchEvent(ev) {
    for (const sub of this.subs) {
      if (sub.kind !== '*' && sub.kind !== ev.kind) continue
      setImmediate(async () => {
        try { await sub.fn(ev) } catch (e) { this.log(`subscriber of "${sub.plugin}" failed on ${ev.kind}: ${e.message}`) }
      })
    }
  }

  emit(session, type, data = {}) { this.ephemeral.emit('e', { session, type, data, ts: Date.now() / 1000 }) }

  async runLifecycle(name, ...args) {
    for (const h of this.lifecycle.get(name) || []) {
      try { await h.fn(...args) } catch (e) { this.log(`lifecycle ${name} of "${h.plugin}" failed: ${e.message}`) }
    }
  }

  collectContext(session, { tools = true } = {}) {
    return this.contexts
      .filter((c) => tools || !c.requiresTools)
      .sort((a, b) => (a.order ?? 100) - (b.order ?? 100))
      .map((c) => ({ id: c.id, text: c.system(session) }))
  }

  // The object a plugin receives. Every call is recorded in `rec` so GET /hello can list what each
  // plugin actually uses (and a test can check that against its README).
  api(pluginId, { manifest = {}, rec = newRecord(), config = {} } = {}) {
    const kernel = this
    const dataDir = path.join(this.home, 'plugins', pluginId)
    const perms = new Set(manifest.permissions || [])
    const note = (list, v) => { if (!list.includes(v)) list.push(v) }
    return Object.freeze({
      id: pluginId,
      kernelVersion: KERNEL_VERSION,
      config,
      root: this.root,
      home: this.home,
      get dataDir() { fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 }); return dataDir },
      env,
      log: {
        append: (session, kind, payload, opts) => {
          const s = kernel.store.open(session); if (!s) throw new Error(`no such session "${session}"`)
          note(rec.logKinds, kind)
          return s.append(kind, payload, { actor: opts?.actor || pluginId })
        },
        read: (session, opts) => kernel.store.open(session)?.read(opts) ?? [],
        readAll: (session) => kernel.store.open(session)?.readAll() ?? [],
        latest: (session, kind) => kernel.store.open(session)?.latest(kind) ?? null,
        create: (opts) => kernel.store.create({ ...opts, actor: pluginId }),
        open: (id) => kernel.store.open(id),
        list: () => kernel.store.list(),
        fork: (id, at, opts) => kernel.store.fork(id, at, opts),
        blobs: kernel.blobs,
      },
      events: {
        on(kind, fn) {
          note(rec.subscribes, kind)
          const sub = { kind, fn, plugin: pluginId }
          kernel.subs.push(sub)
          return () => { kernel.subs = kernel.subs.filter((x) => x !== sub) }
        },
        // ephemeral (not persisted, not in context): live deltas, tool progress, run state
        emit: (session, type, data) => { note(rec.emits, type); kernel.emit(session, type, data) },
        onEphemeral: (fn) => { kernel.ephemeral.on('e', fn); return () => kernel.ephemeral.off('e', fn) },
      },
      tools: {
        register: (spec) => { note(rec.tools, spec.name); return kernel.tools.register(spec, pluginId) },
        list: () => kernel.tools.list(),
        dispatch: (session, call, opts) => kernel.tools.dispatch(session, call, { actor: pluginId, ...opts }),
      },
      policy: { add: (p) => { note(rec.policies, p.id); kernel.tools.addPolicy(p, pluginId) } },
      context: {
        add: (c) => {
          if (!c?.id || typeof c.system !== 'function') throw new Error('context needs {id, system(session)}')
          note(rec.context, c.id); kernel.contexts.push({ ...c, plugin: pluginId })
        },
        collect: (session, opts) => kernel.collectContext(session, opts),
      },
      services: {
        provide: (name, impl) => {
          if (kernel.services.has(name)) throw new Error(`service "${name}" is already provided by "${kernel.services.get(name).plugin}"`)
          note(rec.provides, name); kernel.services.set(name, { impl, plugin: pluginId })
        },
        get: (name) => {
          const s = kernel.services.get(name)
          if (!s) throw new Error(`service "${name}" is not available (plugin "${pluginId}" needs it)`)
          note(rec.uses, name); return s.impl
        },
        has: (name) => kernel.services.has(name),
        optional: (name) => { const s = kernel.services.get(name); if (s) note(rec.uses, name); return s?.impl ?? null },
      },
      http: {
        // mounted at /api/<pluginId><path>. auth: 'token' (default for non-GET) | 'query' | 'none'
        route: (method, p, handler, opts = {}) => {
          const auth = typeof opts === 'string' ? opts : opts.auth
          if (auth && !['token', 'query', 'none'].includes(auth)) throw new Error(`invalid auth "${auth}"`)
          if (RESERVED.has(pluginId)) throw new Error(`plugin id "${pluginId}" is reserved`)
          const full = `/${pluginId}${p}`
          note(rec.routes, `${method.toUpperCase()} /api${full}`)
          kernel.routes.push(compileRoute(method, full, handler, auth, pluginId))
        },
        // serve the web app itself at "/" (only when the standalone server is used); needs permission http:root
        mountRoot: (handler) => {
          if (!perms.has('http:root')) throw new Error(`plugin "${pluginId}" needs permission "http:root" in plugin.json`)
          note(rec.routes, 'ROOT /')
          kernel.rootHandlers.push(handler)
        },
      },
      assets(relDir) { // read-only static files for the plugin's browser modules: /api/assets/<id>/...
        const abs = path.resolve(manifest.dir || '.', relDir)
        kernel.assetDirs.set(pluginId, abs); note(rec.contributes, `assets:${relDir}`)
      },
      contribute: (point, data) => { note(rec.contributes, point); kernel.contributions.push({ plugin: pluginId, point, data }) },
      lifecycle: { on: (name, fn) => { note(rec.lifecycle, name); const l = kernel.lifecycle.get(name) || []; l.push({ plugin: pluginId, fn }); kernel.lifecycle.set(name, l) } },
      onStop: (fn) => kernel.stoppers.push(fn),
      logger: (...a) => console.log(`[${pluginId}]`, ...a),
    })
  }

  // ---- HTTP -----------------------------------------------------------------------------
  // Connect-style. Mount at /api (Vite middleware, or kernel/serve.js).
  get handler() {
    return async (req, res, next) => {
      const g = checkRequest(req)
      if (!g.ok) return fail(res, 403, g.reason)
      const u = new URL(req.url, 'http://x')
      for (const r of this.routes) {
        if (r.method !== req.method) continue
        const m = r.re.exec(u.pathname)
        if (!m) continue
        const auth = r.auth || (req.method === 'GET' ? 'none' : 'token')
        if (auth !== 'none') {
          const given = req.headers['x-harness-token'] || (auth === 'query' ? u.searchParams.get('token') : '')
          if (!tokenMatches(this.token, given)) return fail(res, 403, 'Invalid or missing token (reload the page)')
        }
        const params = {}
        r.keys.forEach((key, i) => (params[key] = decodeURIComponent(m[i + 1])))
        try {
          return await r.handler(req, res, { params, query: u.searchParams, json: () => readJson(req), kernel: this })
        } catch (e) {
          if (!res.headersSent) return fail(res, e.status || 500, e.message)
          return res.end()
        }
      }
      next?.()
    }
  }
}

