/**
 * Filesystem and network confinement of process plugins with bubblewrap (`bwrap`, Linux only).
 *
 * A confined plugin sees a read-only system (/usr, /etc, ... and the folder its interpreter lives
 * in), its own folder and the Python SDK read-only, its data dir read-write, the folders it
 * declares in `capabilities.fs.read` / `fs.write`, a private /tmp, and nothing else: $HOME, the
 * harness data dir (sessions, blobs, the API token) and other plugins' folders do not exist inside.
 * Plugins that declare no `capabilities.net` also get no network (own network namespace); those
 * that do keep the host network so they can reach the egress proxy on 127.0.0.1 (see SECURITY.md).
 *
 * Kernel config `plugins.confine`:
 *   {"mode": "auto"|"bwrap"|"none", "plugins": {"<id>": "bwrap"|"none"}, "ro": ["/opt/conda"],
 *    "bwrap": "/usr/bin/bwrap"}
 *   auto   bwrap when it works on this machine, else unconfined with a warning (default)
 *   bwrap  fail closed: a process plugin that cannot be confined does not start
 *   none   never confine
 *   ro     extra read-only folders for every confined plugin (interpreters outside /usr)
 *   bwrap  path of the bwrap binary (default: "bwrap" on PATH)
 *   python false: do not mount a Python plugin's import folders (see interpreterMounts)
 * A manifest with `"confine": "required"` never starts unconfined, whatever the config says.
 *
 * `plugins.confine.require` ("off" | "process" | "strict"; default "off") refuses unconfined set-ups:
 *   process  every process plugin runs under bwrap ("auto" acts as "bwrap"; "none", global or per
 *            plugin, is refused)
 *   strict   process, and only the harness's own plugins (<root>/plugins) run in-process, no plugin
 *            host has `capabilities.exec`, `plugins.trusted` is exactly the harness's plugins folder,
 *            `capabilities.undeclared` is "deny", `capabilities.mode` "enforce", and
 *            `plugins.hostPermissions` is not false
 * Kernel-wide violations stop the start (requireViolations, from loadPlugins before any setup);
 * a plugin that breaks the rule fails to load (pluginViolation), the others start.
 * A manifest can mount folders named in its own config (`"mounts": {"ro": ["config:roots"]}`):
 * the user picks them in the plugin's settings, the plugin cannot widen them at run time.
 * `"config-dir:<key>"` mounts the folder of a file setting (bind-mounting a single file breaks as
 * soon as an editor replaces it by renaming a new copy over it).
 * Folders a plugin asks for (capabilities.fs, mounts) are mounted only after the user approves
 * them (`plugins.approvedMounts`, see requestedMounts); operator grants count as approved.
 *
 * Before the first confined spawn the kernel runs a probe: a canary file in the harness data dir
 * must be invisible from inside the sandbox. A failing probe counts as "bwrap does not work".
 *
 * Example:
 *   const c = await confinement(kernel, manifest)          // {mode: 'bwrap'} or {mode: 'none', why}
 *   const { cmd, args } = bwrapCommand({ cmd: 'python3', args: ['plugin.py'], cwd: dir,
 *     ro: [dir, sdk], rw: [dataDir], net: false })
 *   spawn(cmd, args, { env })
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, execFileSync } from 'node:child_process'
import { declared } from './caps.ts'
import type { CapManifest } from './caps.ts'

/* eslint-disable @typescript-eslint/no-explicit-any */
export type RequireLevel = 'off' | 'process' | 'strict'
export type MountMode = 'ro' | 'rw'
export interface Mount {
  path: string
  mode: MountMode
  source: string
}
export interface MountRequest extends Mount {
  approved: boolean
}
export interface Approval {
  path: string
  mode: MountMode
}

/** A plugin manifest as the confinement code reads it. */
export interface ConfineManifest extends CapManifest {
  id: string
  dir?: string | undefined
  mode?: string | undefined
  confine?: string | undefined
  mounts?: { ro?: unknown[]; rw?: unknown[] } | undefined
  grants?: Record<string, any> | undefined
  [k: string]: unknown
}

/** Kernel config keys read here (plugins.*). */
interface PluginsConfig {
  confine?: {
    mode?: string
    plugins?: Record<string, string>
    ro?: string[]
    bwrap?: string
    python?: boolean
    require?: string
  }
  trusted?: string[]
  hostPermissions?: boolean
  config?: Record<string, any>
  approvedMounts?: Record<string, unknown>
}

/** The kernel parts this module uses. */
export interface ConfineKernel {
  root: string
  home: string
  config: { plugins?: PluginsConfig }
  caps: { undeclared: string; mode: string }
  confineProbe?: Promise<{ ok: boolean; why?: string }>
  interpreterProbes?: Map<string, Promise<RunResult>>
}

interface RunResult {
  code: number | null
  out: string
  err: string
}

/** System folders bound read-only when they exist (merged-/usr symlinks are bound as they are). */
const SYSTEM_RO = ['/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/etc', '/nix/store']

/** Values of `plugins.confine.mode` and per-plugin overrides. */
const MODES = new Set(['auto', 'bwrap', 'none'])

/** Values of `plugins.confine.require`, weakest first. */
const REQUIRE: readonly RequireLevel[] = ['off', 'process', 'strict']

/**
 * The configured `plugins.confine.require` level.
 *
 * @throws {Error} on an unknown value (a typo must not switch the check off)
 */
export function requireLevel(kernel: ConfineKernel): RequireLevel {
  const v = kernel.config.plugins?.confine?.require ?? 'off'
  if (!(REQUIRE as readonly string[]).includes(v)) {
    throw new Error(`plugins.confine.require: "${v}" is not one of ${REQUIRE.join(', ')}`)
  }
  return v as RequireLevel
}

/** The harness's own plugins folder (the only one `strict` lets run in-process). */
export const ownPluginDir = (kernel: Pick<ConfineKernel, 'root'>): string =>
  path.resolve(kernel.root, 'plugins')

/**
 * Is the plugin one of the harness's own (its folder directly in <root>/plugins)?
 */
export const isOwnPlugin = (
  kernel: Pick<ConfineKernel, 'root'>,
  m: { dir?: string | undefined },
): boolean => !!m.dir && path.dirname(path.resolve(m.dir)) === ownPluginDir(kernel)

/**
 * Kernel-wide settings that break `plugins.confine.require` (checked before any plugin loads).
 *
 * Example: requireViolations(kernel)
 *   // ['plugins.confine.mode is "none" (plugins.confine.require: "process")']
 */
export function requireViolations(kernel: ConfineKernel): string[] {
  const level = requireLevel(kernel)
  if (level === 'off') {
    return []
  }
  const cfg = kernel.config.plugins || {}
  const at = `(plugins.confine.require: "${level}")`
  const out: string[] = []
  if (cfg.confine?.mode === 'none') {
    out.push(`plugins.confine.mode is "none" ${at}`)
  }
  if (level !== 'strict') {
    return out
  }
  if (cfg.trusted) {
    const dirs = cfg.trusted.map((d) => path.resolve(kernel.root, d))
    if (dirs.length !== 1 || dirs[0] !== ownPluginDir(kernel)) {
      out.push(
        `plugins.trusted must be exactly ["plugins"], not ${JSON.stringify(cfg.trusted)} ${at}`,
      )
    }
  }
  if (kernel.caps.undeclared !== 'deny') {
    out.push(`capabilities.undeclared is "${kernel.caps.undeclared}", not "deny" ${at}`)
  }
  if (kernel.caps.mode !== 'enforce') {
    out.push(`capabilities.mode is "${kernel.caps.mode}", not "enforce" ${at}`)
  }
  if (cfg.hostPermissions === false) {
    out.push(
      `plugins.hostPermissions is false (plugin hosts without Node's permission model) ${at}`,
    )
  }
  return out
}

/**
 * Why one plugin may not load under `plugins.confine.require: "strict"` (null: it may). Process
 * plugins are checked when they start (confinement()).
 */
export function pluginViolation(kernel: ConfineKernel, m: ConfineManifest): string | null {
  if (requireLevel(kernel) !== 'strict') {
    return null
  }
  const at = '(plugins.confine.require: "strict")'
  if (m.mode === 'inproc' && !isOwnPlugin(kernel, m)) {
    return `runs in-process but is not one of the harness's own plugins (${ownPluginDir(kernel)}) ${at}`
  }
  if (m.mode?.startsWith('host:') && declared(m, 'exec') === true) {
    return `has capabilities.exec in a plugin host: its child processes escape Node's permission model ${at}`
  }
  return null
}

/**
 * Find an executable on PATH (absolute and relative paths are returned resolved).
 */
export function which(cmd: string, cwd: string): string | null {
  if (cmd.includes('/')) {
    const p = path.resolve(cwd, cmd)
    return fs.existsSync(p) ? p : null
  }
  for (const dir of (process.env.PATH || '').split(':')) {
    const p = path.join(dir || '.', cmd)
    try {
      fs.accessSync(p, fs.constants.X_OK)
      return p
    } catch {
      // not in this folder
    }
  }
  return null
}

/**
 * Folders the command needs to run: its install prefix (e.g. /opt/node22 for /opt/node22/bin/node,
 * ~/.pyenv/versions/3.12 for a pyenv python). Empty for commands under the system folders.
 */
export function commandRoots(cmd: string, cwd: string): string[] {
  const found = which(cmd, cwd)
  if (!found) {
    return []
  }
  const out = new Set<string>()
  for (const p of [found, fs.realpathSync(found)]) {
    if (SYSTEM_RO.some((s) => p === s || p.startsWith(s + '/'))) {
      continue
    }
    // <prefix>/bin/<cmd> -> <prefix>; anything else -> its folder
    const dir = path.dirname(p)
    out.add(path.basename(dir) === 'bin' ? path.dirname(dir) : dir)
  }
  return [...out]
}

/**
 * The bwrap command line for one confined process.
 */
export function bwrapCommand({
  cmd,
  args = [],
  cwd,
  ro = [],
  rw = [],
  net = false,
  home,
  bin = 'bwrap',
}: {
  cmd: string
  args?: string[]
  cwd: string
  ro?: string[]
  rw?: string[]
  net?: boolean
  home?: string | undefined
  bin?: string
}): { cmd: string; args: string[] } {
  const a = ['--die-with-parent', '--new-session', '--unshare-all', '--cap-drop', 'ALL']
  if (net) {
    a.push('--share-net')
  }
  for (const p of SYSTEM_RO) {
    a.push('--ro-bind-try', p, p)
  }
  a.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp')
  // /etc/resolv.conf is often a symlink into /run; bind what it points to so DNS works with net
  if (net) {
    a.push('--ro-bind-try', '/run/systemd/resolve', '/run/systemd/resolve')
  }
  for (const p of uniq(ro)) {
    a.push('--ro-bind', p, p)
  }
  for (const p of uniq(rw)) {
    a.push('--bind', p, p)
  }
  const h = home || rw[0]
  if (h) {
    a.push('--setenv', 'HOME', h)
  }
  a.push('--chdir', cwd, '--', cmd, ...args)
  return { cmd: bin, args: a }
}

/** Existing, de-duplicated absolute paths (missing ones are skipped: bwrap would fail on them). */
function uniq(list: string[]): string[] {
  return [...new Set(list.map((p) => path.resolve(p)))].filter((p) => fs.existsSync(p))
}

/**
 * Does bwrap confine processes on this machine? Runs once per kernel: spawns `sh` in a sandbox
 * built like a plugin's and checks that a canary file in the harness data dir is not visible.
 */
export function probe(kernel: ConfineKernel): Promise<{ ok: boolean; why?: string }> {
  if (kernel.confineProbe) {
    return kernel.confineProbe
  }
  kernel.confineProbe = (async () => {
    if (process.platform !== 'linux') {
      return { ok: false, why: `bwrap is Linux only (platform ${process.platform})` }
    }
    const bin = bwrapBin(kernel)
    try {
      execFileSync(bin, ['--version'], { stdio: 'ignore' })
    } catch {
      return {
        ok: false,
        why: `"${bin}" not found (install bubblewrap: apt/dnf install bubblewrap)`,
      }
    }
    const canary = path.join(kernel.home, '.confine-canary')
    fs.writeFileSync(canary, 'if you can read this, confinement is broken\n', { mode: 0o600 })
    const work = fs.mkdtempSync(path.join(kernel.home, '.confine-probe-'))
    try {
      const { cmd, args } = bwrapCommand({
        cmd: '/bin/sh',
        args: ['-c', 'if [ -e "$1" ]; then echo VISIBLE; else echo HIDDEN; fi', 'sh', canary],
        cwd: work,
        rw: [work],
        bin,
      })
      const out = await run(cmd, args)
      if (out.code !== 0) {
        return {
          ok: false,
          why: `bwrap failed: ${out.err.trim().split('\n').at(-1) || String(out.code)}`,
        }
      }
      if (out.out.trim() !== 'HIDDEN') {
        return { ok: false, why: 'probe: a file outside the sandbox was visible inside it' }
      }
      return { ok: true }
    } finally {
      fs.rmSync(work, { recursive: true, force: true })
      fs.rmSync(canary, { force: true })
    }
  })()
  return kernel.confineProbe
}

/**
 * The bwrap binary to use (`plugins.confine.bwrap`, default "bwrap" on PATH).
 */
export const bwrapBin = (kernel: ConfineKernel): string =>
  kernel.config.plugins?.confine?.bwrap || 'bwrap'

/** Run a command and collect its output (never rejects; killed after 20 s). */
function run(
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<RunResult> {
  return new Promise((resolve) => {
    let out = ''
    let err = ''
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000, ...opts })
    child.stdout.on('data', (d: Buffer) => (out += d))
    child.stderr.on('data', (d: Buffer) => (err += d))
    child.on('error', (e) => resolve({ code: -1, out, err: e.message }))
    child.on('close', (code) => resolve({ code, out, err }))
  })
}

/**
 * Decide how one process plugin runs.
 *
 * @throws {Error} when confinement is required (manifest or config) but bwrap does not work
 */
export async function confinement(
  kernel: ConfineKernel,
  manifest: ConfineManifest,
): Promise<{ mode: 'bwrap' | 'none'; why?: string }> {
  const cfg = kernel.config.plugins?.confine || {}
  const required = manifest.confine === 'required'
  let mode = cfg.plugins?.[manifest.id] || cfg.mode || 'auto'
  if (!MODES.has(mode)) {
    throw new Error(`plugins.confine: "${mode}" is not one of auto, bwrap, none`)
  }
  const level = requireLevel(kernel)
  if (level !== 'off') {
    if (mode === 'none') {
      throw new Error(
        `plugins.confine says "none" for this plugin but plugins.confine.require is "${level}"`,
      )
    }
    mode = 'bwrap' // "auto" may not fall back to unconfined
  }
  if (required && mode === 'none') {
    throw new Error(
      `plugin requires confinement ("confine": "required") but plugins.confine says "none"`,
    )
  }
  if (mode === 'none') {
    return { mode: 'none', why: 'plugins.confine is "none"' }
  }
  const p = await probe(kernel)
  if (p.ok) {
    return { mode: 'bwrap' }
  }
  const pwhy = p.why ?? 'unknown'
  if (required || mode === 'bwrap') {
    const why = required
      ? 'manifest "confine": "required"'
      : level !== 'off'
        ? `plugins.confine.require is "${level}"`
        : 'plugins.confine is "bwrap"'
    throw new Error(`cannot confine the plugin and it may not run unconfined (${why}): ${pwhy}`)
  }
  return { mode: 'none', why: pwhy }
}

/**
 * The folders a plugin asks for beyond its own (its folder, data dir, SDK, interpreter), each with
 * where the request comes from and whether the user approved it.
 *
 * Sources: `manifest` (capabilities.fs, literal `mounts` entries), `config` (`mounts` entries
 * "config:<key>", paths the user typed in the plugin's settings) and `grant` (kernel config
 * `plugins.grants.<id>.fs`, written by the operator: approved by definition). Everything else is
 * mounted only once listed in kernel config `plugins.approvedMounts.<id>`: `[{path, mode}]`. An
 * approval covers its sub-folders, and an "rw" approval covers a read-only request.
 *
 * Example:
 *   requestedMounts(kernel, manifest, { config: { roots: ['~/papers'] }, approvals: [] })
 *   // [{path: '/home/joe/papers', mode: 'ro', source: 'config', approved: false}]
 */
export function requestedMounts(
  kernel: ConfineKernel,
  manifest: ConfineManifest,
  o: { config?: Record<string, any>; approvals?: unknown } = {},
): MountRequest[] {
  const pc = kernel.config.plugins || {}
  const config = o.config ?? pc.config?.[manifest.id] ?? {}
  const approvals = normaliseApprovals(kernel, o.approvals ?? pc.approvedMounts?.[manifest.id])
  const abs = (p: unknown) => path.resolve(kernel.root, expandHome(String(p)))
  const granted: Record<MountMode, string[]> = {
    ro: (manifest.grants?.['fs']?.read || []).map(abs),
    rw: (manifest.grants?.['fs']?.write || []).map(abs),
  }
  /**
   * Expand "config:<key>" (the path(s) in that setting) and "config-dir:<key>" (the folder holding
   * the file named in that setting) entries of `mounts` from the plugin config.
   */
  const fromConfig = (list: unknown[] | undefined): Array<{ p: unknown; source: string }> =>
    (list || []).flatMap((e) => {
      const m = /^config(-dir)?:([\w.-]+)$/.exec(String(e))
      if (!m?.[2]) {
        return [{ p: e, source: 'manifest' }]
      }
      const v = m[2].split('.').reduce<any>((x, key) => (x == null ? x : x[key]), config)
      return (Array.isArray(v) ? v : v ? [v] : [])
        .map((x: any) => (typeof x === 'object' ? x?.path : x))
        .filter(Boolean)
        .map((x: unknown) => ({ p: m[1] ? path.dirname(abs(x)) : x, source: 'config' }))
    })
  const out = new Map<string, MountRequest>()
  /** Add one request (an rw request of the same path replaces a ro one). */
  const add = (p: unknown, mode: MountMode, source: string) => {
    const a = abs(p)
    const prev = out.get(a)
    if (prev && (prev.mode === 'rw' || mode === 'ro')) {
      return
    }
    const isGrant = granted[mode].includes(a) || (mode === 'ro' && granted.rw.includes(a))
    const src = isGrant ? 'grant' : source
    out.set(a, { path: a, mode, source: src, approved: isGrant || covers(approvals, a, mode) })
  }
  const fsCaps = (manifest.capabilities?.['fs'] || {}) as { read?: unknown[]; write?: unknown[] }
  for (const p of fsCaps.read || []) {
    add(p, 'ro', 'manifest')
  }
  for (const p of fsCaps.write || []) {
    add(p, 'rw', 'manifest')
  }
  for (const e of fromConfig(manifest.mounts?.ro)) {
    add(e.p, 'ro', e.source)
  }
  for (const e of fromConfig(manifest.mounts?.rw)) {
    add(e.p, 'rw', e.source)
  }
  return [...out.values()]
}

/**
 * Approval entries as absolute paths; anything malformed is dropped.
 */
export function normaliseApprovals(kernel: Pick<ConfineKernel, 'root'>, list: unknown): Approval[] {
  return (Array.isArray(list) ? list : [])
    .filter(
      (x): x is Approval => x && typeof x.path === 'string' && (x.mode === 'ro' || x.mode === 'rw'),
    )
    .map((x) => ({ path: path.resolve(kernel.root, expandHome(x.path)), mode: x.mode }))
}

/**
 * Is a request covered by an approval (same folder or a parent; rw covers ro)?
 */
export function covers(approvals: readonly Approval[], p: string, mode: MountMode): boolean {
  return approvals.some(
    (a) =>
      (a.mode === 'rw' || mode === 'ro') &&
      (p === a.path || p.startsWith(a.path.endsWith(path.sep) ? a.path : a.path + path.sep)),
  )
}

/**
 * The folders a confined plugin sees: its own (always), the approved requests and the folders its
 * interpreter imports from (when probed), each with where it comes from.
 *
 * Sources: `plugin` (its folder), `sdk`, `command` (the interpreter's install prefix), `operator`
 * (plugins.confine.ro), `data` (its data dir), `interpreter` (sys.path / editable installs, see
 * interpreterMounts) and, for approved requests, theirs (`manifest`, `config`, `grant`).
 */
export function mounts(
  kernel: ConfineKernel,
  manifest: ConfineManifest,
  {
    dataDir,
    sdk,
    cmd,
    config = {},
    interpreter,
  }: {
    dataDir: string
    sdk: string
    cmd: string
    config?: Record<string, any>
    interpreter?: { mounts: string[] } | null | undefined
  },
): { ro: string[]; rw: string[]; net: boolean; pending: MountRequest[]; list: Mount[] } {
  const cfg = kernel.config.plugins?.confine || {}
  const abs = (p: string) => path.resolve(kernel.root, expandHome(p))
  const req = requestedMounts(kernel, manifest, { config })
  const ok = req.filter((r) => r.approved)
  const list: Mount[] = []
  const seen = new Set<string>()
  /** Add a mount once (first source wins; an rw entry of a path upgrades a ro one). */
  const add = (p: string | undefined, mode: MountMode, source: string) => {
    if (!p) {
      return
    }
    const a = path.resolve(p)
    if (!fs.existsSync(a)) {
      return
    }
    if (seen.has(a)) {
      const prev = list.find((x) => x.path === a)
      if (prev && mode === 'rw' && prev.mode === 'ro') {
        Object.assign(prev, { mode, source })
      }
      return
    }
    seen.add(a)
    list.push({ path: a, mode, source })
  }
  add(manifest.dir, 'ro', 'plugin')
  add(sdk, 'ro', 'sdk')
  commandRoots(cmd, manifest.dir ?? '.').forEach((p) => add(p, 'ro', 'command'))
  ;(cfg.ro || []).map(abs).forEach((p) => add(p, 'ro', 'operator'))
  ok.filter((r) => r.mode === 'ro').forEach((r) => add(r.path, 'ro', r.source))
  ;(interpreter?.mounts || []).forEach((p) => add(p, 'ro', 'interpreter'))
  add(dataDir, 'rw', 'data')
  ok.filter((r) => r.mode === 'rw').forEach((r) => add(r.path, 'rw', r.source))
  return {
    ro: list.filter((x) => x.mode === 'ro').map((x) => x.path),
    rw: list.filter((x) => x.mode === 'rw').map((x) => x.path),
    net: ((d) => Array.isArray(d) && d.length > 0)(declared(manifest, 'net')),
    pending: req.filter((r) => !r.approved),
    list,
  }
}

/** Python run by interpreterMounts: where this interpreter imports from (stdlib only). */
const PY_PROBE = `
import json, sys
ed = {}
for name, mod in list(sys.modules.items()):
    if name.startswith("__editable__") and hasattr(mod, "MAPPING"):
        for k, v in dict(getattr(mod, "MAPPING") or {}).items():
            ed[k] = v
        for k, v in dict(getattr(mod, "NAMESPACES", None) or {}).items():
            for x in v:
                ed.setdefault(k, x)
print(json.dumps({"executable": sys.executable, "version": sys.version.split()[0],
                  "path": [p for p in sys.path if p], "editable": ed}))
`

/**
 * Is this command a Python interpreter (python, python3, python3.12, ... possibly via a symlink)?
 */
export function isPython(cmd: string, cwd: string): boolean {
  const found = which(cmd, cwd)
  const names = [cmd, found, found ? fs.realpathSync(found) : null].filter((n): n is string => !!n)
  return names.some((n) => /^python[0-9.]*$/.test(path.basename(n)))
}

/**
 * Folders a Python plugin imports from, found by running its interpreter once, unconfined, with
 * the plugin's environment: existing `sys.path` entries and the targets of setuptools editable
 * finders (`pip install -e`), minus what is mounted anyway (system folders, its own folder, the
 * SDK, the interpreter prefix) and minus refused folders (the harness data dir, $HOME itself).
 * Cached per interpreter, folder and PYTHONPATH for the kernel's lifetime.
 *
 * Off with `plugins.confine.python: false`. Exposes the source of every package on that
 * interpreter's path to the plugin, read-only (docs/SECURITY.md).
 *
 * Example:
 *   await interpreterMounts(kernel, manifest, { cmd: 'python3', env, skip: [dir, sdk] })
 *   // {python: '/opt/conda/bin/python', mounts: ['/home/joe/src/trainer/src'],
 *   //  editable: {trainer_client: '/home/joe/src/trainer/src/trainer_client'},
 *   //  refused: [{path: '/home/joe', why: 'it is your home folder'}]}
 */
export async function interpreterMounts(
  kernel: ConfineKernel,
  manifest: ConfineManifest,
  { cmd, env, skip = [] }: { cmd: string; env?: NodeJS.ProcessEnv; skip?: string[] },
): Promise<{
  python?: string
  version?: string
  mounts: string[]
  editable: Record<string, string>
  refused: Array<{ path: string; why: string }>
  error?: string
} | null> {
  const dir = manifest.dir ?? '.'
  if (kernel.config.plugins?.confine?.python === false || !isPython(cmd, dir)) {
    return null
  }
  const exe = which(cmd, dir)
  const key = [exe && fs.realpathSync(exe), dir, env?.['PYTHONPATH'] || ''].join('|')
  kernel.interpreterProbes ||= new Map()
  let probeRun = kernel.interpreterProbes.get(key)
  if (!probeRun) {
    probeRun = run(cmd, ['-c', PY_PROBE], { cwd: dir, ...(env ? { env } : {}) })
    kernel.interpreterProbes.set(key, probeRun)
  }
  const out = await probeRun
  let info: {
    executable?: string
    version?: string
    path?: unknown[]
    editable?: Record<string, string>
  }
  try {
    info = JSON.parse(out.out.trim().split('\n').at(-1) ?? '')
  } catch {
    const err = (out.err || '').trim().split('\n').at(-1) || `exit ${out.code}`
    return { mounts: [], editable: {}, refused: [], error: `interpreter probe failed: ${err}` }
  }
  const covered = [...SYSTEM_RO, ...skip.map((p) => path.resolve(p))]
  const inside = (p: string, d: string) => p === d || p.startsWith(d.endsWith('/') ? d : d + '/')
  const userHome = path.resolve(os.homedir())
  const mounts: string[] = []
  const refused: Array<{ path: string; why: string }> = []
  const cands = [...(info.path || []), ...Object.values(info.editable || {})]
  for (const raw of cands) {
    if (typeof raw !== 'string' || !path.isAbsolute(raw) || !fs.existsSync(raw)) {
      continue
    }
    const p = fs.realpathSync(raw)
    if (covered.some((d) => inside(p, d)) || mounts.some((d) => inside(p, d))) {
      continue
    }
    const why =
      refusedMount(kernel, p) ||
      (p === userHome || userHome.startsWith(p + '/') ? 'it is your home folder' : null)
    if (why) {
      if (!refused.some((r) => r.path === p)) {
        refused.push({ path: p, why })
      }
      continue
    }
    // a parent replaces the sub-folders already listed
    for (let i = mounts.length - 1; i >= 0; i -= 1) {
      if (inside(mounts[i] as string, p)) {
        mounts.splice(i, 1)
      }
    }
    mounts.push(p)
  }
  return {
    ...(info.executable ? { python: info.executable } : {}),
    ...(info.version ? { version: info.version } : {}),
    mounts,
    editable: info.editable || {},
    refused,
  }
}

/**
 * Why a folder may never be mounted into a plugin, or null when it may: `/` and anything that
 * contains the harness data dir or sits inside it (sessions, blobs, the API token, every plugin's
 * data), except the plugin's own data dir; and the config file (API keys) or a folder holding it.
 *
 * Example: refusedMount(kernel, '/')   // 'it contains the harness data dir'
 */
export function refusedMount(
  kernel: Pick<ConfineKernel, 'home'> & { configPath?: string | null },
  p: string,
  dataDir?: string,
): string | null {
  // bwrap binds what a path points to: judge the real path as well as the written one, so a
  // symlink to (or into) the harness data dir is refused like the folder itself
  /** The real path of `x` (symlinks resolved), or `x` itself when it does not exist. */
  const real = (x: string) => {
    try {
      return fs.realpathSync(x)
    } catch {
      return path.resolve(x) // missing: nothing to follow (bwrap skips missing --ro-bind-try)
    }
  }
  const homes = [...new Set([path.resolve(kernel.home), real(kernel.home)])]
  const owns = dataDir ? [...new Set([path.resolve(dataDir), real(dataDir)])] : []
  const configs = kernel.configPath
    ? [...new Set([path.resolve(kernel.configPath), real(kernel.configPath)])]
    : []
  for (const abs of new Set([path.resolve(p), real(p)])) {
    if (owns.some((own) => abs === own || abs.startsWith(own + path.sep))) {
      continue
    }
    for (const home of homes) {
      if (abs === '/' || abs === home || home.startsWith(abs + path.sep)) {
        return 'it contains the harness data dir'
      }
      if (abs.startsWith(home + path.sep)) {
        return 'it is inside the harness data dir'
      }
    }
    // the config file holds API keys and may live outside the data dir (the project root)
    for (const file of configs) {
      if (abs === file || file.startsWith(abs + path.sep)) {
        return 'it contains the config file (API keys)'
      }
    }
  }
  return null
}

/**
 * Expand a leading "~" to $HOME.
 */
export const expandHome = (p: string): string =>
  String(p).replace(/^~(?=$|\/)/, process.env.HOME || '/')
