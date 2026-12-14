/**
 * Filesystem and network confinement of process plugins with bubblewrap (`bwrap`, Linux only).
 *
 * A confined plugin sees a read-only system (/usr, parts of /etc, ... and the folder its
 * interpreter lives in), its own folder and the Python SDK read-only, its data dir read-write, the folders it
 * declares in `capabilities.fs.read` / `fs.write`, a private /tmp, and nothing else: $HOME, the
 * harness data dir (sessions, blobs, the API token) and other plugins' folders do not exist inside.
 * Every confined plugin and host has its own network namespace. One that declares `capabilities.net`
 * reaches the kernel's egress proxy through a Unix socket bound into the sandbox and a loopback
 * forwarder inside it (kernel/netshim.ts), and nothing else: see netMode(). Only a plugin whose
 * manifest says `"network": "host"` keeps the host network (see SECURITY.md).
 *
 * Plugin hosts (kernel/hosts.ts) use the same sandbox around the whole host process, decided by
 * hostConfinement(): the strictest setting among the group's members wins.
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
 *   process  every process plugin and plugin host runs under bwrap ("auto" acts as "bwrap"; "none",
 *            global or per plugin, is refused)
 *   strict   process, and only the harness's own plugins (<root>/plugins) run in-process, bwrap
 *            can forbid nested user namespaces (--disable-userns), `plugins.trusted` is exactly
 *            the harness's plugins folder, `capabilities.undeclared` is "deny",
 *            `capabilities.mode` "enforce", and `plugins.hostPermissions` is not false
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
import { refusedFolder } from '../sdk/roots.ts'
import { SHIM_PORT, SHIM_SOCKET } from './netshim.ts'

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
  confineProbe?: Promise<ProbeResult>
  interpreterProbes?: Map<string, Promise<RunResult>>
  netproxy?: { socket: string } | null
}

/** What probe() found: bwrap works (`ok`) and whether it can also forbid nested user namespaces. */
export interface ProbeResult {
  ok: boolean
  why?: string | undefined
  userns?: boolean
}

interface RunResult {
  code: number | null
  out: string
  err: string
}

/** System folders bound read-only when they exist (merged-/usr symlinks are bound as they are). */
const SYSTEM_RO = ['/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/nix/store']

/**
 * The parts of /etc a confined process gets (read-only, each only if it exists): the dynamic
 * loader cache, certificates and TLS policy, name resolution, users and groups, time zone and the
 * links Debian-style systems keep their commands behind. Not /etc as a whole: no ssh, sudoers,
 * shadow, fstab or other software's configuration. More with `plugins.confine.ro`.
 */
const ETC_RO = [
  '/etc/ld.so.cache',
  '/etc/ld.so.conf',
  '/etc/ld.so.conf.d',
  '/etc/ssl',
  '/etc/ca-certificates',
  '/etc/pki',
  '/etc/crypto-policies',
  '/etc/resolv.conf',
  '/etc/hosts',
  '/etc/host.conf',
  '/etc/nsswitch.conf',
  '/etc/gai.conf',
  '/etc/services',
  '/etc/protocols',
  '/etc/passwd',
  '/etc/group',
  '/etc/localtime',
  '/etc/timezone',
  '/etc/alternatives',
  '/etc/os-release',
  '/etc/mime.types',
]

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
 * plugins and plugin hosts are checked when they start (confinement(), hostConfinement()): they
 * must run under bwrap, a host's child processes (`capabilities.exec`) included, and bwrap must be
 * able to forbid nested user namespaces.
 */
export function pluginViolation(kernel: ConfineKernel, m: ConfineManifest): string | null {
  if (requireLevel(kernel) !== 'strict') {
    return null
  }
  const at = '(plugins.confine.require: "strict")'
  if (m.mode === 'inproc' && !isOwnPlugin(kernel, m)) {
    return `runs in-process but is not one of the harness's own plugins (${ownPluginDir(kernel)}) ${at}`
  }
  if (m.network === 'host' && !isOwnPlugin(kernel, m)) {
    return `needs the host network ("network": "host") but is not one of the harness's own plugins ${at}`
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

/** How a confined plugin or host reaches the network: not at all, only the egress proxy, or the host's. */
export type NetMode = 'none' | 'proxy' | 'host'

/**
 * The network a confined plugin (or a host and its members) gets. A plugin without
 * `capabilities.net` has none; one that declares it goes through the egress proxy; one whose
 * manifest says `"network": "host"` keeps the host's network (it listens or connects on its own),
 * and so does any plugin when the kernel has no proxy socket.
 *
 * Example:
 *   netMode(kernel, [manifest])   // 'proxy'
 */
export function netMode(kernel: Pick<ConfineKernel, 'netproxy'>, list: ConfineManifest[]): NetMode {
  if (!list.some((m) => ((d) => Array.isArray(d) && d.length > 0)(declared(m, 'net')))) {
    return list.some((m) => m.network === 'host') ? 'host' : 'none'
  }
  if (list.some((m) => m.network === 'host') || !kernel.netproxy?.socket) {
    return 'host'
  }
  return 'proxy'
}

/**
 * The bwrap command line for one confined process.
 *
 * Besides its own namespaces the process gets: no capabilities, a new session, a private /tmp and
 * /run, the host name "plugin", and (`userns`, default true) no way to create nested user
 * namespaces (`--unshare-user --disable-userns`, bwrap 0.8 or newer: a common first step of
 * kernel exploits). `confinement()` reports whether this machine supports it. The environment
 * is whatever the caller passes to spawn (kernel/sandboxenv.ts); it is not cleared here because
 * secrets must not travel as `--setenv` arguments (visible in /proc/<pid>/cmdline).
 *
 * `net` shares the host network. `proxy` instead gives the sandbox its own (empty) network and
 * binds the proxy's Unix socket at /run/netproxy.sock; a process plugin's command is wrapped in
 * `node netshim.ts`, which listens on 127.0.0.1:3128 inside and forwards to it (a host starts the
 * forwarder itself, `shim` left out).
 *
 * Example:
 *   bwrapCommand({ cmd: 'python3', args: ['p.py'], cwd: dir, ro: [dir], rw: [data], userns: false })
 */
export function bwrapCommand({
  cmd,
  args = [],
  cwd,
  ro = [],
  rw = [],
  net = false,
  proxy,
  userns = true,
  home,
  bin = 'bwrap',
}: {
  cmd: string
  args?: string[]
  cwd: string
  ro?: string[]
  rw?: string[]
  net?: boolean
  proxy?: { socket: string; shim?: { node: string; script: string } } | undefined
  userns?: boolean
  home?: string | undefined
  bin?: string
}): { cmd: string; args: string[] } {
  const a = ['--die-with-parent', '--new-session', '--unshare-all', '--cap-drop', 'ALL']
  if (userns) {
    a.push('--unshare-user', '--disable-userns')
  }
  a.push('--hostname', 'plugin')
  if (net) {
    a.push('--share-net')
  }
  for (const p of [...SYSTEM_RO, ...ETC_RO]) {
    a.push('--ro-bind-try', p, p)
  }
  a.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/run')
  // /etc/resolv.conf is often a symlink into /run; bind what it points to so DNS works with net
  if (net) {
    a.push('--ro-bind-try', '/run/systemd/resolve', '/run/systemd/resolve')
  }
  const shim = proxy?.shim
  const more = shim ? [path.dirname(shim.script), ...commandRoots(shim.node, cwd)] : []
  for (const p of uniq([...ro, ...more])) {
    a.push('--ro-bind', p, p)
  }
  for (const p of uniq(rw)) {
    a.push('--bind', p, p)
  }
  if (proxy) {
    a.push('--bind', proxy.socket, SHIM_SOCKET)
  }
  const h = home || rw[0]
  if (h) {
    a.push('--setenv', 'HOME', h)
  }
  if (proxy && shim) {
    a.push(
      '--chdir',
      cwd,
      '--',
      shim.node,
      shim.script,
      SHIM_SOCKET,
      String(SHIM_PORT),
      '--',
      cmd,
      ...args,
    )
  } else {
    a.push('--chdir', cwd, '--', cmd, ...args)
  }
  return { cmd: bin, args: a }
}

/** Existing, de-duplicated absolute paths (missing ones are skipped: bwrap would fail on them). */
function uniq(list: string[]): string[] {
  return [...new Set(list.map((p) => path.resolve(p)))].filter((p) => fs.existsSync(p))
}

/**
 * Does bwrap confine processes on this machine? Runs once per kernel: spawns `sh` in a sandbox
 * built like a plugin's and checks that a canary file in the harness data dir is not visible.
 * Then the same with the nested-user-namespace ban (`--disable-userns`): `userns` is true when
 * that works and a process inside cannot create a user namespace of its own; false (with the reason
 * in `why`) when only the weaker sandbox works (bwrap older than 0.8, or a policy that refuses it).
 */
export function probe(kernel: ConfineKernel): Promise<ProbeResult> {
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
      const strong = await probeOnce({ bin, canary, work, userns: true })
      if (strong.ok) {
        return { ok: true, userns: true }
      }
      const weak = await probeOnce({ bin, canary, work, userns: false })
      if (weak.ok) {
        return { ok: true, userns: false, why: `no ban on nested user namespaces: ${strong.why}` }
      }
      return { ok: false, why: weak.why }
    } finally {
      fs.rmSync(work, { recursive: true, force: true })
      fs.rmSync(canary, { force: true })
    }
  })()
  return kernel.confineProbe
}

/**
 * One probe sandbox: is the canary hidden and (with `userns`) is a nested user namespace refused?
 * Without `unshare` inside the sandbox the second check is skipped (bwrap's own exit code decides).
 */
async function probeOnce({
  bin,
  canary,
  work,
  userns,
}: {
  bin: string
  canary: string
  work: string
  userns: boolean
}): Promise<{ ok: boolean; why?: string }> {
  const script =
    'if [ -e "$1" ]; then echo VISIBLE; else echo HIDDEN; fi; ' +
    'if command -v unshare >/dev/null && unshare -U true 2>/dev/null; then echo USERNS_OPEN; fi'
  const { cmd, args } = bwrapCommand({
    cmd: '/bin/sh',
    args: ['-c', script, 'sh', canary],
    cwd: work,
    rw: [work],
    userns,
    bin,
  })
  const out = await run(cmd, args)
  if (out.code !== 0) {
    return {
      ok: false,
      why: `bwrap failed: ${out.err.trim().split('\n').at(-1) || String(out.code)}`,
    }
  }
  const seen = out.out.trim().split('\n')
  if (seen[0] !== 'HIDDEN') {
    return { ok: false, why: 'probe: a file outside the sandbox was visible inside it' }
  }
  if (userns && seen.includes('USERNS_OPEN')) {
    return { ok: false, why: 'probe: a process inside could still create a user namespace' }
  }
  return { ok: true }
}

/**
 * The bwrap binary to use (`plugins.confine.bwrap`, default "bwrap" on PATH).
 */
export const bwrapBin = (kernel: Pick<ConfineKernel, 'config'>): string =>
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

/** How one process or plugin host runs: under bwrap (`userns`: nested user namespaces banned) or not. */
export interface Confinement {
  mode: 'bwrap' | 'none'
  why?: string | undefined
  userns?: boolean
}

/**
 * Decide how one process plugin runs.
 *
 * @throws {Error} when confinement is required (manifest or config) but bwrap does not work
 */
export async function confinement(
  kernel: ConfineKernel,
  manifest: ConfineManifest,
): Promise<Confinement> {
  const cfg = kernel.config.plugins?.confine || {}
  return decide(kernel, {
    mode: cfg.plugins?.[manifest.id] || cfg.mode || 'auto',
    required: manifest.confine === 'required',
  })
}

/**
 * Decide how one plugin host runs. A host is as strict as its strictest member: any member with
 * `"confine": "required"` or a per-plugin "bwrap" makes the group require bwrap, and the group runs
 * unconfined only when the global mode says "none" and no member asks for more.
 *
 * @throws {Error} when confinement is required (manifest, config) but bwrap does not work
 */
export async function hostConfinement(
  kernel: ConfineKernel,
  manifests: ConfineManifest[],
): Promise<Confinement> {
  const cfg = kernel.config.plugins?.confine || {}
  const modes = manifests.map((m) => cfg.plugins?.[m.id] || cfg.mode || 'auto')
  const mode = modes.includes('bwrap')
    ? 'bwrap'
    : modes.every((x) => x === 'none') && modes.length
      ? 'none'
      : 'auto'
  return decide(kernel, { mode, required: manifests.some((m) => m.confine === 'required') })
}

/** The decision itself, for one process plugin or host (see confinement, hostConfinement). */
async function decide(
  kernel: ConfineKernel,
  { mode: wanted, required }: { mode: string; required: boolean },
): Promise<Confinement> {
  let mode = wanted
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
    if (level === 'strict' && !p.userns) {
      throw new Error(
        `bwrap cannot forbid nested user namespaces (--disable-userns) and plugins.confine.require is "strict": ${p.why}`,
      )
    }
    return p.userns ? { mode: 'bwrap', userns: true } : { mode: 'bwrap', userns: false, why: p.why }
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

/**
 * Python run by interpreterMounts: where this interpreter imports from (stdlib only). Extra argv
 * entries are the plugin's PYTHONPATH (the probe runs with -E, so it lists them, never imports them).
 */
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
here = sys.path[0] if sys.path else ""
print(json.dumps({"executable": sys.executable, "version": sys.version.split()[0],
                  "path": [p for p in sys.path[1:] + sys.argv[1:] if p and p != here],
                  "editable": ed}))
`

/**
 * The probe's command: the interpreter under bwrap with the whole file system read-only, the
 * harness data dir hidden, no network, and `-E` (no PYTHON* variables). It runs a script from a
 * fresh folder that holds only that script, so nothing from the plugin's folder (a `json.py`, a
 * `sitecustomize.py`) can be imported. Exported for tests.
 *
 * Example:
 *   probeCommand(kernel, '/usr/bin/python3', '/tmp/probe-x/probe.py', ['/opt/sdk'], true)
 *   // {cmd: 'bwrap', args: ['--die-with-parent', ..., '--', '/usr/bin/python3', '-E', ...]}
 */
export function probeCommand(
  kernel: Pick<ConfineKernel, 'home' | 'config'>,
  exe: string,
  script: string,
  pythonPath: string[],
  userns: boolean,
): { cmd: string; args: string[] } {
  const a = ['--die-with-parent', '--new-session', '--unshare-all', '--cap-drop', 'ALL']
  if (userns) {
    a.push('--unshare-user', '--disable-userns')
  }
  a.push('--ro-bind', '/', '/', '--proc', '/proc', '--dev', '/dev')
  if (fs.existsSync(kernel.home)) {
    a.push('--tmpfs', path.resolve(kernel.home))
  }
  a.push('--chdir', path.dirname(script), '--', exe, '-E', script, ...pythonPath)
  return { cmd: bwrapBin(kernel), args: a }
}

/**
 * Is this command a Python interpreter (python, python3, python3.12, ... possibly via a symlink)?
 */
export function isPython(cmd: string, cwd: string): boolean {
  const found = which(cmd, cwd)
  const names = [cmd, found, found ? fs.realpathSync(found) : null].filter((n): n is string => !!n)
  return names.some((n) => /^python[0-9.]*$/.test(path.basename(n)))
}

/**
 * Folders a Python plugin imports from, found by running its interpreter once under a read-only
 * bwrap with no network (probeCommand; never in the plugin's folder, never a binary inside it): existing `sys.path` entries and the targets of setuptools editable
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
  if (!exe) {
    return {
      mounts: [],
      editable: {},
      refused: [],
      error: `interpreter probe failed: "${cmd}" not found`,
    }
  }
  const real = fs.realpathSync(exe)
  const pdir = fs.realpathSync(path.resolve(dir))
  if (real === pdir || real.startsWith(pdir + '/') || exe.startsWith(pdir + '/')) {
    // the plugin's own binary: never run it outside the plugin's sandbox (docs/SECURITY.md, K-1)
    return {
      mounts: [],
      editable: {},
      refused: [],
      error: `interpreter probe skipped: "${cmd}" is inside the plugin folder`,
    }
  }
  const pythonPath = String(env?.['PYTHONPATH'] || '')
    .split(':')
    .filter((p) => p && path.isAbsolute(p))
  const key = [real, dir, pythonPath.join(':')].join('|')
  kernel.interpreterProbes ||= new Map()
  let probeRun = kernel.interpreterProbes.get(key)
  if (!probeRun) {
    probeRun = (async (): Promise<RunResult> => {
      const p = await probe(kernel)
      if (!p.ok) {
        return { code: -1, out: '', err: `bwrap does not work here (${p.why})` }
      }
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-pyprobe-'))
      try {
        const script = path.join(tmpDir, 'probe.py')
        fs.writeFileSync(script, PY_PROBE, { mode: 0o644 })
        const c = probeCommand(kernel, real, script, pythonPath, p.userns !== false)
        return await run(c.cmd, c.args, {
          ...(env ? { env: { ...env, PYTHONPATH: '' } } : {}),
        })
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true })
      }
    })()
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
 * The rule lives in sdk/roots.ts (refusedFolder), which sandbox-podman applies to data folders.
 *
 * Example: refusedMount(kernel, '/')   // 'it contains the harness data dir'
 */
export function refusedMount(
  kernel: Pick<ConfineKernel, 'home'> & { configPath?: string | null },
  p: string,
  dataDir?: string,
): string | null {
  return refusedFolder(p, { home: kernel.home, configPath: kernel.configPath ?? null, dataDir })
}

/**
 * Expand a leading "~" to $HOME.
 */
export const expandHome = (p: string): string =>
  String(p).replace(/^~(?=$|\/)/, process.env.HOME || '/')
