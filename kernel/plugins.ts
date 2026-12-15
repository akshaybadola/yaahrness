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
 *                                 (default: the harness's own plugins/ folder); only plugins
 *                                 directly in such a folder, not in folders nested deeper
 *   "runtime": {"train-ops": "inproc", "contrib-x": "host:untrusted"}
 *       inproc        imported into the kernel process (full privileges; capability checks only)
 *       host:<group>  run in plugin host <group> (kernel/hosts.ts); plugins in a group share it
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
import { newRecord } from './router.ts'
import { startProcessPlugin } from './procplugin.ts'
import { env } from './util.ts'
import { depGraph, serviceNames } from './deps.ts'
import { mergeCaps } from './caps.ts'
import { requireLevel, requireViolations, pluginViolation, isOwnPlugin } from './confine.ts'
import { cleanModes, cleanToolsets } from './toolsets.ts'
import { describeError } from './errors.ts'
import { redact } from './logger.ts'
import {
  applyConfigEnv,
  claimShellNames,
  normalizeSettings,
  optionsOf,
  withShell,
} from './options.ts'
import { managedProblems } from './managed.ts'

/* eslint-disable @typescript-eslint/no-explicit-any */
/** The kernel object (kernel/index.js, still JS): orchestration code here touches most of it. */
type Kernel = any

/** A discovered plugin manifest (plugin.json plus what discover fills in). */
export interface Manifest {
  id: string
  version?: string
  runtime: string
  entry: string
  dir: string
  command?: string[]
  default?: boolean
  capabilities?: Record<string, unknown> | undefined
  /** set by the kernel only: operator grants (never read from plugin.json) */
  grants?: Record<string, unknown>
  /** set by the kernel only */
  mode?: string
  modeError?: string
  [k: string]: unknown
}

interface Logger {
  debug(msg: string, fields?: object): void
  info(msg: string, fields?: object): void
  warn(msg: string, fields?: object): void
  error(msg: string, fields?: unknown): void
}

/**
 * Manifest keys only the kernel sets. Read from plugin.json they would let a plugin grant itself
 * what needs the operator (`grants`: session reach, strict capabilities, auto-approved mounts) or
 * claim a runtime (`mode`): they are dropped with a warning.
 */
export const KERNEL_KEYS: readonly string[] = [
  'grants',
  'mode',
  'modeError',
  'confinement',
  'error',
]

/** Is `entry` a file inside `dir` (no "..", no absolute path)? */
function inside(dir: string, entry: string): boolean {
  const abs = path.resolve(dir, entry)
  return abs.startsWith(path.resolve(dir) + path.sep)
}

/** The kernel's own version (package.json), matched against manifests' `engines.harness`. */
export const KERNEL_VERSION: string = JSON.parse(
  fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version

const ID_RE = /^[a-z][a-z0-9-]{0,40}$/

/** Folder names in a plugin dir that are never plugins and not worth a warning. */
const IGNORED = /^(\.|node_modules$|__pycache__$|dist$)/

/**
 * A hint for a folder without plugin.json: where plugins one or two levels down are, so the user
 * can point pluginDirs at the right folder (e.g. a repo whose plugins live in <repo>/plugins).
 */
function nestedHint(folder: string): string {
  const parents = new Set<string>()
  /** Walk `dir` (up to `depth` levels) for plugin folders. */
  const look = (dir: string, depth: number) => {
    let ents: fs.Dirent[] = []
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return // ignore: an unreadable folder just gives no hint
    }
    for (const e of ents) {
      if (!e.isDirectory() || IGNORED.test(e.name)) {
        continue
      }
      const p = path.join(dir, e.name)
      if (fs.existsSync(path.join(p, 'plugin.json'))) {
        parents.add(dir)
      } else if (depth < 2) {
        look(p, depth + 1)
      }
    }
  }
  look(folder, 1)
  const list = [...parents]
  return list.length
    ? `; it has plugins in ${list.join(', ')}: add ${list.length > 1 ? 'those folders' : 'that folder'} to pluginDirs instead`
    : ''
}

/**
 * Scan plugin directories for folders containing plugin.json.
 * Broken manifests are returned under a "!<folder>" key so they can be shown as failed.
 */
export function discover(
  dirs: string[],
  log: Logger | null = null,
  { optional = [] }: { optional?: string[] } = {},
): Map<string, Manifest | { id: string; error: string }> {
  const found = new Map<string, Manifest | { id: string; error: string }>()
  for (const dir of dirs) {
    let ents: fs.Dirent[] = []
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true })
    } catch (e) {
      const err = e as NodeJS.ErrnoException
      const quiet = err.code === 'ENOENT' && optional.includes(dir)
      log?.[quiet ? 'debug' : 'warn'](
        `plugin dir skipped: cannot read ${dir} (${err.code || err.message})`,
      )
      continue
    }
    log?.debug('scanning plugin dir', { dir, entries: ents.length })
    for (const e of ents) {
      const sub = path.join(dir, e.name)
      const mf = path.join(sub, 'plugin.json')
      if (e.isSymbolicLink()) {
        log?.warn(`not loaded: ${sub} is a symlink (plugin dirs do not follow symlinks)`)
        continue
      }
      if (!e.isDirectory() || IGNORED.test(e.name)) {
        continue
      }
      if (!fs.existsSync(mf)) {
        log?.warn(`not a plugin: ${sub} has no plugin.json${nestedHint(sub)}`)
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
        if (m.tenancy !== undefined && m.tenancy !== 'user' && m.tenancy !== 'operator') {
          throw new Error(
            `"tenancy" must be "user" or "operator", not ${JSON.stringify(m.tenancy)}`,
          )
        }
        if (m.network !== undefined && m.network !== 'host') {
          throw new Error(`"network" must be "host" when given, not ${JSON.stringify(m.network)}`)
        }
        if (m.entry !== undefined && (typeof m.entry !== 'string' || !inside(sub, m.entry))) {
          throw new Error(
            `"entry" must be a file inside the plugin folder, not ${JSON.stringify(m.entry)}`,
          )
        }
        const smuggled = KERNEL_KEYS.filter((key) => Object.hasOwn(m, key))
        if (smuggled.length) {
          log?.warn(
            `plugin "${m.id}": ${smuggled.join(', ')} in plugin.json ignored (only the kernel sets them)`,
          )
          for (const key of smuggled) {
            delete m[key]
          }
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
        const msg = err instanceof Error ? err.message : String(err)
        log?.error(`broken plugin manifest ${mf}: ${msg}`)
        found.set(`!${e.name}`, { id: e.name, error: `${mf}: ${msg}` })
      }
    }
  }
  // an option with a place in a plugin's config is a field; one shell variable, one option
  const ok = [...found.values()].filter((m): m is Manifest => !('error' in m))
  const fixed = claimShellNames(
    ok.map((m) => normalizeSettings(m, (s) => log?.warn(s))),
    (s) => log?.warn(s),
  )
  for (const m of fixed) {
    found.set(m.id, m)
  }
  return found
}

/**
 * (Kernel config `plugins.grants.<id>`: capabilities the operator adds to a plugin's declaration,
 * e.g. `{"net": ["127.0.0.1"]}` for a test server or `{"fs": {"read": ["docs"]}}`.)
 *
 * Where a plugin runs: "process", "inproc" or "host:<group>".
 */
export function runtimeOf(
  kernel: Kernel,
  m: { runtime?: string | undefined; id: string; dir?: string | undefined },
): string {
  if (m.runtime === 'process') {
    return 'process'
  }
  const cfg = kernel.config.plugins || {}
  const chosen = cfg.runtime?.[m.id]
  const own = path.join(kernel.root, 'plugins')
  const parent = path.dirname(path.resolve(m.dir ?? '.'))
  if (chosen) {
    if (chosen !== 'inproc' && !/^host:[a-z0-9-]+$/.test(chosen)) {
      throw new Error(`plugins.runtime.${m.id}: "${chosen}" is not "inproc" or "host:<group>"`)
    }
    if (chosen === 'inproc' && kernel.managed && parent !== own) {
      // managedProblems refuses such a config; never run a foreign plugin in a user's kernel anyway
      return `host:${m.id}`
    }
    return chosen
  }
  const trusted = (
    (cfg.trusted as string[] | undefined) || [path.join(kernel.root, 'plugins')]
  ).map((d) => path.resolve(kernel.root, d))
  // exact parent: a repo copied into plugins/ does not bring its own plugins/ folder in with it
  const inTrusted = trusted.some((d) => parent === d)
  if (inTrusted && kernel.managed && parent !== own) {
    return `host:${m.id}` // as above: only the harness's own plugins run in a managed kernel
  }
  return inTrusted ? 'inproc' : `host:${m.id}`
}

/**
 * Load every enabled plugin in dependency order (services a plugin `requires` load first).
 * Plugins with a missing or failed dependency are marked failed instead of aborting start-up.
 */
export async function loadPlugins(kernel: Kernel): Promise<void> {
  const cfg = kernel.config.plugins || {}
  if (kernel.managed) {
    const problems = managedProblems(kernel)
    if (problems.length) {
      // the gateway generated this config: refuse to start rather than run a user's kernel with more privileges
      throw new Error(`refusing to start in managed mode:\n  ${problems.join('\n  ')}`)
    }
    kernel.log.info(
      'managed mode: settings, logs, folder approvals and plugin grants are the operator’s',
    )
  }
  const violations = requireViolations(kernel)
  if (violations.length) {
    // refuse to start rather than run with a weaker set-up than the operator asked for
    throw new Error(
      `refusing to start: the configuration breaks plugins.confine.require\n  ${violations.join('\n  ')}`,
    )
  }
  if (requireLevel(kernel) !== 'off') {
    kernel.log.info(`plugins.confine.require: "${requireLevel(kernel)}"`)
  }
  const enabledEnv = env('HARNESS_PLUGINS')
  const enabledList = enabledEnv
    ? enabledEnv
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : (cfg.enabled as string[] | undefined)
  const log: Logger = kernel.log
  const found = discover(kernel.pluginDirs, log, {
    optional: kernel.defaultPluginDir ? [kernel.defaultPluginDir] : [],
  })
  log.debug(`discovered plugins \n\t${[...found.keys()].join(',\n\t')}`)
  log.debug('enabled list', {
    from: enabledEnv
      ? 'HARNESS_PLUGINS'
      : cfg.enabled
        ? 'config plugins.enabled'
        : 'manifest defaults',
    enabled: enabledList || null,
  })

  for (const id of enabledList || []) {
    if (![...found.values()].some((m) => m.id === id)) {
      log.error(
        `enabled plugin "${id}" not found in any plugin dir (${kernel.pluginDirs.join(', ')})`,
      )
    }
  }

  const todo = new Map<string, Manifest>()
  for (const [key, entry] of found) {
    if (key.startsWith('!') || 'error' in entry) {
      kernel.plugins.set(entry.id, {
        manifest: { id: entry.id },
        status: 'failed',
        error: (entry as { error: string }).error,
        rec: newRecord(),
      })
      continue
    }
    const m = entry as Manifest
    const on = enabledList ? enabledList.includes(m.id) : m.default !== false
    if (on && kernel.managed && m.tenancy !== 'user') {
      // the gateway refuses these in profiles; a managed kernel never loads one either
      const why = `an operator plugin (tenancy "${m.tenancy ?? 'unset'}"): not loaded in a managed kernel`
      log.error(`plugin "${m.id}" is ${why}`)
      kernel.plugins.set(m.id, { manifest: m, status: 'failed', error: why, rec: newRecord() })
      continue
    }
    if (!on) {
      log.debug('plugin disabled', { id: m.id })
      kernel.plugins.set(m.id, { manifest: m, status: 'disabled', rec: newRecord() })
      continue
    }
    todo.set(m.id, m)
  }

  // versions, ranges, engines and duplicate providers are checked before anything loads
  const manifests = [...found].filter(([key]) => !key.startsWith('!')).map(([, m]) => m as Manifest)
  // every plugin found, enabled or not: who else declares a secret (kernel/secrets.ts)
  kernel.manifests = manifests
  // the config file's env: section (and server.*, log.*) into process.env, before any setup()
  applyConfigEnv(kernel.config, optionsOf(manifests), (line) => log.warn(line))
  const graph = depGraph(manifests, KERNEL_VERSION)
  const enabledSet = new Set(todo.keys())
  const plan = new Map<string, Manifest[]>()
  for (const m of todo.values()) {
    const grant = cfg.grants?.[m.id]
    if (grant) {
      // operator grants extend the declaration explicitly (shown in GET /plugins/:id/capabilities)
      m.capabilities = mergeCaps(m.capabilities, grant)
      m.grants = grant
      log.info(`operator grant for "${m.id}" applied`, { grant })
    }
    if (!m.capabilities && kernel.caps.undeclared === 'deny') {
      m.mode = 'invalid'
      m.modeError =
        'declares no capabilities: add a "capabilities" block to plugin.json ({} for none; ' +
        'docs/PLUGIN_CONTRACT.md) or grant them in plugins.grants (kernel config ' +
        'capabilities.undeclared is "deny")'
      continue
    }
    // toolsets and suggested modes: keep the valid entries, say what was dropped (never fatal)
    {
      const ts = cleanToolsets(m.toolsets)
      const ms = cleanModes(m.modes, m.id)
      for (const why of [...ts.problems, ...ms.problems]) {
        log.warn(`plugin "${m.id}" manifest: ${why}`)
      }
      m.toolsets = ts.toolsets
      m.modes = ms.modes
    }
    try {
      m.mode = runtimeOf(kernel, m)
      const why = pluginViolation(kernel, m)
      if (why) {
        throw new Error(why)
      }
    } catch (e) {
      m.mode = 'invalid'
      m.modeError = (e as Error).message
      log.debug('invalid runtime', { id: m.id, error: m.modeError })
      continue
    }
    if (m.mode === 'inproc' && !isOwnPlugin(kernel, m)) {
      log.warn(
        `plugin "${m.id}" runs in-process with full kernel privileges but is not in the harness's ` +
          `plugins/ folder (${m.dir}); set plugins.runtime.${m.id} to "host:${m.id}" to isolate it`,
      )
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
      log.error(`plugin "${m.id}" not loaded: ${problems.join('; ')}`)
      todo.delete(m.id)
      kernel.plugins.set(m.id, {
        manifest: m,
        status: 'failed',
        error: problems.join('; '),
        rec: newRecord(),
      })
    }
  }

  const provided = new Set<string>()
  const providers = new Map<string, string>() // service -> plugin id (declared)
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
        log.error(
          `plugin "${m.id}" not loaded: requires service "${missing[0]}" which no enabled plugin provides`,
        )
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
    log.error(
      `plugin "${m.id}" not loaded: dependency cycle or failed dependency (${serviceNames(m).requires.join(', ')})`,
    )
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
 */
async function loadOne(
  kernel: Kernel,
  m: Manifest,
  config: Record<string, unknown>,
): Promise<void> {
  const rec = newRecord()
  // shell variables named by the plugin's options override what the config file says
  const shell = withShell(m, config)
  for (const e of shell.errors) {
    kernel.log.warn(`plugin "${m.id}": ${e} (ignored)`)
  }
  config = shell.config
  const k = kernel.api(m.id, { manifest: m, rec, config })
  const entry: { manifest: Manifest; status: string; rec: unknown; mode: string; error?: string } =
    {
      manifest: m,
      status: 'loading',
      rec,
      mode: m.mode || 'inproc',
    }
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
        (globalThis as { __HARNESS_BUNDLED__?: Record<string, any> }).__HARNESS_BUNDLED__?.[
          `${m.id}/${m.entry}`
        ] || (await import(pathToFileURL(path.join(m.dir, m.entry)).href))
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
    kernel.log.info(`plugin "${m.id}"${m.version ? ' ' + m.version : ''} loaded`, {
      mode: entry.mode,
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
        kernel.log.warn(`plugin "${m.id}" effective config unavailable: ${(e as Error).message}`)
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
 */
function unload(kernel: Kernel, id: string): void {
  for (const [name, s] of [...kernel.tools.specs]) {
    if (s.owner === id) {
      kernel.tools.specs.delete(name)
    }
  }
  const notOwn = (x: { owner?: string; plugin?: string }) => (x.owner ?? x.plugin) !== id
  kernel.tools.policies = kernel.tools.policies.filter(notOwn)
  kernel.routes = kernel.routes.filter(notOwn)
  kernel.contexts = kernel.contexts.filter(notOwn)
  kernel.subs = kernel.subs.filter(notOwn)
  kernel.contributions = kernel.contributions.filter(notOwn)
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
      list.filter((h: { plugin?: string }) => h.plugin !== id),
    )
  }
}
