/**
 * Plugin discovery, dependency ordering and loading.
 *
 * A plugin is a folder with plugin.json:
 *   { "id", "version", "description", "runtime": "node"|"process", "entry": "index.js" | "command": [...],
 *     "requires": [service] | {service: range}, "optional": (same), "provides": [service] | {service: version},
 *     "engines": {"harness": range}, "permissions": [...], "default": true }   (see kernel/deps.js)
 * Node plugins export default { setup(k), teardown?() } (or just a setup function).
 * Process plugins speak JSON-lines over stdio (docs/PLUGIN_PROTOCOL.md).
 *
 * Where a Node plugin runs is explicit (kernel config `plugins`):
 *   "trusted": ["plugins"]        folders whose Node plugins run in the kernel process by default
 *                                 (default: the harness's own plugins/ folder)
 *   "runtime": {"train-ops": "inproc", "contrib-x": "host:untrusted"}
 *       inproc        imported into the kernel process (full privileges; capability checks only)
 *       host:<group>  run in plugin host <group> (kernel/hosts.js); plugins in a group share it
 * Node plugins outside the trusted folders and not listed run in their own host `host:<id>`.
 *
 * Example:
 *   plugins/hello/plugin.json   { "id": "hello", "version": "1.0.0" }
 *   plugins/hello/index.js      export default { setup(k) { k.tools.register({...}) } }
 *   // the kernel calls loadPlugins(kernel) once at start-up
 */
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { newRecord } from './router.js'
import { startProcessPlugin } from './procplugin.js'
import { env } from './util.js'
import { depGraph, serviceNames } from './deps.js'
import { mergeCaps } from './caps.js'
import { describeError } from './errors.js'
import { redact } from './logger.js'

/** The kernel's own version (package.json), matched against manifests' `engines.harness`. */
export const KERNEL_VERSION = JSON.parse(
  fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version

const ID_RE = /^[a-z][a-z0-9-]{0,40}$/

/**
 * Scan plugin directories for folders containing plugin.json.
 * Broken manifests are returned under a "!<folder>" key so they can be shown as failed.
 *
 * @param {string[]} dirs
 * @returns {Map<string, object>} id -> manifest (with runtime, entry and dir filled in)
 */
export function discover(dirs, log = null) {
  const found = new Map()
  for (const dir of dirs) {
    let ents = []
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true })
    } catch (e) {
      log?.debug('plugin dir unreadable, skipped', { dir, error: e.code || e.message })
      continue
    }
    log?.debug('scanning plugin dir', { dir, entries: ents.length })
    for (const e of ents) {
      const mf = path.join(dir, e.name, 'plugin.json')
      if (!e.isDirectory() || !fs.existsSync(mf)) {
        if (e.isDirectory() || e.isSymbolicLink()) {
          log?.debug('not a plugin (no plugin.json, or a symlink)', {
            path: path.join(dir, e.name),
          })
        }
        continue
      }
      try {
        const m = JSON.parse(fs.readFileSync(mf, 'utf8'))
        if (!ID_RE.test(m.id || '')) {
          throw new Error(`invalid id "${m.id}"`)
        }
        if (found.has(m.id)) {
          throw new Error(`duplicate plugin id "${m.id}"`)
        }
        if ((m.runtime || 'node') === 'process' && !Array.isArray(m.command)) {
          throw new Error('process plugins need "command": [...]')
        }
        found.set(m.id, {
          ...m,
          runtime: m.runtime || 'node',
          entry: m.entry || 'index.js',
          dir: path.join(dir, e.name),
        })
        log?.debug('found plugin', {
          id: m.id,
          version: m.version,
          runtime: m.runtime || 'node',
          dir: path.join(dir, e.name),
        })
      } catch (err) {
        log?.debug('broken plugin manifest', { path: mf, error: err.message })
        found.set(`!${e.name}`, { id: e.name, error: `${mf}: ${err.message}` })
      }
    }
  }
  return found
}

/**
 * (Kernel config `plugins.grants.<id>`: capabilities the operator adds to a plugin's declaration,
 * e.g. `{"net": ["127.0.0.1"]}` for a test server or `{"fs": {"read": ["docs"]}}`.)
 *
 * Where a plugin runs: "process", "inproc" or "host:<group>".
 *
 * @param {object} kernel
 * @param {object} m  manifest
 * @returns {string}
 */
export function runtimeOf(kernel, m) {
  if (m.runtime === 'process') {
    return 'process'
  }
  const cfg = kernel.config.plugins || {}
  const chosen = cfg.runtime?.[m.id]
  if (chosen) {
    if (chosen !== 'inproc' && !/^host:[a-z0-9-]+$/.test(chosen)) {
      throw new Error(`plugins.runtime.${m.id}: "${chosen}" is not "inproc" or "host:<group>"`)
    }
    return chosen
  }
  const trusted = (cfg.trusted || [path.join(kernel.root, 'plugins')]).map((d) =>
    path.resolve(kernel.root, d),
  )
  const inTrusted = trusted.some((d) => path.resolve(m.dir).startsWith(d + path.sep))
  return inTrusted ? 'inproc' : `host:${m.id}`
}

/**
 * Load every enabled plugin in dependency order (services a plugin `requires` load first).
 * Plugins with a missing or failed dependency are marked failed instead of aborting start-up.
 *
 * @param {object} kernel
 * @returns {Promise<void>}
 */
export async function loadPlugins(kernel) {
  const cfg = kernel.config.plugins || {}
  const enabledEnv = env('HARNESS_PLUGINS')
  const enabledList = enabledEnv
    ? enabledEnv
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : cfg.enabled
  const log = kernel.log
  const found = discover(kernel.pluginDirs, log)
  log.debug(`discovered plugins \n\t${[...found.keys()].join(',\n\t')}`)
  log.debug('enabled list', {
    from: enabledEnv
      ? 'HARNESS_PLUGINS'
      : cfg.enabled
        ? 'config plugins.enabled'
        : 'manifest defaults',
    enabled: enabledList || null,
  })

  const todo = new Map()
  for (const [key, m] of found) {
    if (key.startsWith('!')) {
      kernel.plugins.set(m.id, {
        manifest: { id: m.id },
        status: 'failed',
        error: m.error,
        rec: newRecord(),
      })
      continue
    }
    const on = enabledList ? enabledList.includes(m.id) : m.default !== false
    if (!on) {
      log.debug('plugin disabled', { id: m.id })
      kernel.plugins.set(m.id, { manifest: m, status: 'disabled', rec: newRecord() })
      continue
    }
    todo.set(m.id, m)
  }

  // versions, ranges, engines and duplicate providers are checked before anything loads
  const manifests = [...found].filter(([key]) => !key.startsWith('!')).map(([, m]) => m)
  const graph = depGraph(manifests, KERNEL_VERSION)
  const enabledSet = new Set(todo.keys())
  const plan = new Map()
  for (const m of todo.values()) {
    const grant = cfg.grants?.[m.id]
    if (grant) {
      // operator grants extend the declaration explicitly (shown in GET /plugins/:id/capabilities)
      m.capabilities = mergeCaps(m.capabilities, grant)
      m.grants = grant
      log.debug('operator grant applied', { id: m.id, grant })
    }
    try {
      m.mode = runtimeOf(kernel, m)
    } catch (e) {
      m.mode = 'invalid'
      m.modeError = e.message
      log.debug('invalid runtime', { id: m.id, error: e.message })
      continue
    }
    log.debug('plugin runtime', { id: m.id, mode: m.mode, capabilities: m.capabilities })
    if (m.mode.startsWith('host:')) {
      const g = m.mode.slice(5)
      plan.set(g, [...(plan.get(g) || []), m])
    }
  }
  log.debug(
    'plugin host groups',
    Object.fromEntries([...plan].map(([g, ms]) => [g, ms.map((m) => m.id)])),
  )
  kernel.hosts?.plan(plan)
  for (const m of [...todo.values()]) {
    const problems = graph.check(m.id, enabledSet)
    if (problems.length) {
      log.debug('dependency check failed', { id: m.id, problems })
      todo.delete(m.id)
      kernel.plugins.set(m.id, {
        manifest: m,
        status: 'failed',
        error: problems.join('; '),
        rec: newRecord(),
      })
    }
  }

  const provided = new Set()
  const providers = new Map() // service -> plugin id (declared)
  for (const m of todo.values()) {
    for (const s of serviceNames(m).provides) {
      providers.set(s, m.id)
    }
  }

  let progress = true
  while (todo.size && progress) {
    progress = false
    for (const m of [...todo.values()]) {
      const names = serviceNames(m)
      const needs = names.requires
      const waitingOn = [...needs, ...names.optional.filter((s) => providers.has(s))].filter(
        (s) => !provided.has(s),
      )
      const missing = needs.filter((s) => !providers.has(s))
      if (missing.length) {
        log.debug('missing required service', { id: m.id, missing })
        todo.delete(m.id)
        progress = true
        kernel.plugins.set(m.id, {
          manifest: m,
          status: 'failed',
          error: `requires service "${missing[0]}" which no enabled plugin provides`,
          rec: newRecord(),
        })
        continue
      }
      if (waitingOn.length) {
        continue
      }
      todo.delete(m.id)
      progress = true
      log.debug('loading plugin', {
        id: m.id,
        requires: names.requires,
        optional: names.optional,
        provides: names.provides,
      })
      await loadOne(kernel, m, cfg.config?.[m.id] || {})
      const loaded = kernel.plugins.get(m.id).status === 'loaded'
      for (const service of names.provides) {
        if (loaded) {
          provided.add(service)
        } else {
          providers.delete(service)
        }
      }
    }
  }
  for (const m of todo.values()) {
    log.debug('never loaded (cycle or failed dependency)', { id: m.id })
    kernel.plugins.set(m.id, {
      manifest: m,
      status: 'failed',
      error: `dependency cycle or failed dependency (${serviceNames(m).requires.join(', ')})`,
      rec: newRecord(),
    })
  }
}

/**
 * Load one plugin: import it (or spawn it), run setup and verify it provided what it promised.
 * On failure everything it registered is rolled back and the plugin is marked failed.
 *
 * @param {object} kernel
 * @param {object} m  the plugin manifest
 * @param {object} config  plugin config from harness.config.json
 * @returns {Promise<void>}
 */
async function loadOne(kernel, m, config) {
  const rec = newRecord()
  const k = kernel.api(m.id, { manifest: m, rec, config })
  const entry = { manifest: m, status: 'loading', rec, mode: m.mode || 'inproc' }
  kernel.plugins.set(m.id, entry)
  const t0 = Date.now()
  if (config && Object.keys(config).length) {
    kernel.log.debug(`plugin "${m.id}" config`, redact(config))
  }
  try {
    if (m.mode === 'invalid') {
      throw new Error(m.modeError)
    }
    if (m.runtime === 'process') {
      await startProcessPlugin({ kernel, manifest: m, k, config })
    } else if (m.mode?.startsWith('host:')) {
      await kernel.hosts.load(m.mode.slice(5), m, k, config)
    } else {
      // `npm run bundle` pre-registers in-process plugins (scripts/bundle.mjs); else import from disk
      const mod =
        globalThis.__HARNESS_BUNDLED__?.[`${m.id}/${m.entry}`] ||
        (await import(pathToFileURL(path.join(m.dir, m.entry)).href))
      const def = mod.default
      const setup = typeof def === 'function' ? def : def?.setup
      if (typeof setup !== 'function') {
        throw new Error('default export must be a function or { setup(k) }')
      }
      await setup(k)
      if (def?.teardown) {
        kernel.stoppers.push(() => def.teardown())
      }
    }
    for (const s of serviceNames(m).provides) {
      if (!kernel.services.has(s)) {
        throw new Error(
          `manifest says it provides "${s}" but it never called services.provide("${s}")`,
        )
      }
    }
    entry.status = 'loaded'
    kernel.log.debug(`plugin "${m.id}" loaded`, {
      mode: entry.mode,
      version: m.version,
      ms: Date.now() - t0,
    })
    const eff = kernel.effective.get(m.id)
    if (eff) {
      try {
        kernel.log.debug(
          `plugin "${m.id}" effective config`,
          redact(await (typeof eff === 'function' ? eff() : eff)),
        )
      } catch (e) {
        kernel.log.debug(`plugin "${m.id}" effective config unavailable`, { error: e.message })
      }
    }
  } catch (e) {
    entry.status = 'failed'
    entry.error = describeError(e).message
    unload(kernel, m.id)
    kernel.log.error(`plugin "${m.id}" (${m.mode || m.runtime}) failed to load`, e)
  }
}

/**
 * Roll back everything a plugin registered (used when its setup throws).
 *
 * @param {object} kernel
 * @param {string} id  plugin id
 */
function unload(kernel, id) {
  for (const [name, s] of [...kernel.tools.specs]) {
    if (s.owner === id) {
      kernel.tools.specs.delete(name)
    }
  }
  kernel.tools.policies = kernel.tools.policies.filter((p) => p.owner !== id)
  kernel.routes = kernel.routes.filter((r) => r.plugin !== id)
  kernel.contexts = kernel.contexts.filter((c) => c.plugin !== id)
  kernel.subs = kernel.subs.filter((s) => s.plugin !== id)
  kernel.contributions = kernel.contributions.filter((c) => c.plugin !== id)
  kernel.effective.delete(id)
  kernel.onConfig.delete(id)
  for (const [kind, u] of [...kernel.userKinds]) {
    if (u.plugin === id) {
      kernel.userKinds.delete(kind)
    }
  }
  for (const [name, s] of [...kernel.services]) {
    if (s.plugin === id) {
      kernel.services.delete(name)
    }
  }
  for (const [n, list] of kernel.lifecycle) {
    kernel.lifecycle.set(
      n,
      list.filter((h) => h.plugin !== id),
    )
  }
}
