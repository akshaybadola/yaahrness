/**
 * Filesystem and network confinement of process plugins with bubblewrap (`bwrap`, Linux only).
 *
 * A confined plugin sees a read-only system (/usr, /etc, ... and the folder its interpreter lives
 * in), its own folder and the Python SDK read-only, its data dir read-write, the folders it
 * declares in `capabilities.fs.read` / `fs.write`, a private /tmp, and nothing else: $HOME, the
 * harness data dir (sessions, blobs, harness.env) and other plugins' folders do not exist inside.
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
 * A manifest with `"confine": "required"` never starts unconfined, whatever the config says.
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
import path from 'node:path'
import { spawn, execFileSync } from 'node:child_process'
import { declared } from './caps.js'

/** System folders bound read-only when they exist (merged-/usr symlinks are bound as they are). */
const SYSTEM_RO = ['/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/etc', '/nix/store']

/** Values of `plugins.confine.mode` and per-plugin overrides. */
const MODES = new Set(['auto', 'bwrap', 'none'])

/**
 * Find an executable on PATH (absolute and relative paths are returned resolved).
 *
 * @param {string} cmd
 * @param {string} cwd  folder a relative command is resolved against
 * @returns {string|null}
 */
export function which(cmd, cwd) {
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
 *
 * @param {string} cmd
 * @param {string} cwd
 * @returns {string[]}
 */
export function commandRoots(cmd, cwd) {
  const found = which(cmd, cwd)
  if (!found) {
    return []
  }
  const out = new Set()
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
 *
 * @param {{cmd: string, args?: string[], cwd: string, ro?: string[], rw?: string[], net?: boolean,
 *   home?: string, bin?: string}} o  `home`: value of $HOME inside (a writable folder; default the
 *   first rw); `bin`: the bwrap binary
 * @returns {{cmd: string, args: string[]}}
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
}) {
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
function uniq(list) {
  return [...new Set(list.map((p) => path.resolve(p)))].filter((p) => fs.existsSync(p))
}

/**
 * Does bwrap confine processes on this machine? Runs once per kernel: spawns `sh` in a sandbox
 * built like a plugin's and checks that a canary file in the harness data dir is not visible.
 *
 * @param {object} kernel
 * @returns {Promise<{ok: boolean, why?: string}>}
 */
export function probe(kernel) {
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
        return { ok: false, why: `bwrap failed: ${out.err.trim().split('\n').at(-1) || out.code}` }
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
 *
 * @param {object} kernel
 * @returns {string}
 */
export const bwrapBin = (kernel) => kernel.config.plugins?.confine?.bwrap || 'bwrap'

/** Run a command and collect its output (never rejects). */
function run(cmd, args) {
  return new Promise((resolve) => {
    let out = ''
    let err = ''
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (err += d))
    child.on('error', (e) => resolve({ code: -1, out, err: e.message }))
    child.on('close', (code) => resolve({ code, out, err }))
  })
}

/**
 * Decide how one process plugin runs.
 *
 * @param {object} kernel
 * @param {object} manifest
 * @returns {Promise<{mode: 'bwrap'|'none', why?: string}>}
 * @throws {Error} when confinement is required (manifest or config) but bwrap does not work
 */
export async function confinement(kernel, manifest) {
  const cfg = kernel.config.plugins?.confine || {}
  const required = manifest.confine === 'required'
  let mode = cfg.plugins?.[manifest.id] || cfg.mode || 'auto'
  if (!MODES.has(mode)) {
    throw new Error(`plugins.confine: "${mode}" is not one of auto, bwrap, none`)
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
  if (required || mode === 'bwrap') {
    throw new Error(
      `cannot confine the plugin and it may not run unconfined (${required ? 'manifest "confine": "required"' : 'plugins.confine is "bwrap"'}): ${p.why}`,
    )
  }
  return { mode: 'none', why: p.why }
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
 *
 * @param {object} kernel
 * @param {object} manifest  (with operator grants merged into `capabilities`, raw ones in `grants`)
 * @param {{config?: object, approvals?: {path: string, mode: string}[]}} [o]  default: the
 *   kernel's config for this plugin and its approvals
 * @returns {{path: string, mode: 'ro'|'rw', source: string, approved: boolean}[]}
 */
export function requestedMounts(kernel, manifest, o = {}) {
  const pc = kernel.config.plugins || {}
  const config = o.config ?? pc.config?.[manifest.id] ?? {}
  const approvals = normaliseApprovals(kernel, o.approvals ?? pc.approvedMounts?.[manifest.id])
  const abs = (p) => path.resolve(kernel.root, expandHome(p))
  const granted = {
    ro: (manifest.grants?.fs?.read || []).map(abs),
    rw: (manifest.grants?.fs?.write || []).map(abs),
  }
  /**
   * Expand "config:<key>" (the path(s) in that setting) and "config-dir:<key>" (the folder holding
   * the file named in that setting) entries of `mounts` from the plugin config.
   */
  const fromConfig = (list) =>
    (list || []).flatMap((e) => {
      const m = /^config(-dir)?:([\w.-]+)$/.exec(String(e))
      if (!m) {
        return [{ p: e, source: 'manifest' }]
      }
      const v = m[2].split('.').reduce((x, key) => (x == null ? x : x[key]), config)
      return (Array.isArray(v) ? v : v ? [v] : [])
        .map((x) => (typeof x === 'object' ? x?.path : x))
        .filter(Boolean)
        .map((x) => ({ p: m[1] ? path.dirname(abs(x)) : x, source: 'config' }))
    })
  const out = new Map()
  /** Add one request (an rw request of the same path replaces a ro one). */
  const add = (p, mode, source) => {
    const a = abs(p)
    const prev = out.get(a)
    if (prev && (prev.mode === 'rw' || mode === 'ro')) {
      return
    }
    const isGrant = granted[mode].includes(a) || (mode === 'ro' && granted.rw.includes(a))
    const src = isGrant ? 'grant' : source
    out.set(a, { path: a, mode, source: src, approved: isGrant || covers(approvals, a, mode) })
  }
  for (const p of manifest.capabilities?.fs?.read || []) {
    add(p, 'ro', 'manifest')
  }
  for (const p of manifest.capabilities?.fs?.write || []) {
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
 *
 * @param {object} kernel
 * @param {any} list
 * @returns {{path: string, mode: 'ro'|'rw'}[]}
 */
export function normaliseApprovals(kernel, list) {
  return (Array.isArray(list) ? list : [])
    .filter((x) => x && typeof x.path === 'string' && ['ro', 'rw'].includes(x.mode))
    .map((x) => ({ path: path.resolve(kernel.root, expandHome(x.path)), mode: x.mode }))
}

/**
 * Is a request covered by an approval (same folder or a parent; rw covers ro)?
 *
 * @param {{path: string, mode: string}[]} approvals
 * @param {string} p  absolute path
 * @param {'ro'|'rw'} mode
 * @returns {boolean}
 */
export function covers(approvals, p, mode) {
  return approvals.some(
    (a) =>
      (a.mode === 'rw' || mode === 'ro') &&
      (p === a.path || p.startsWith(a.path.endsWith(path.sep) ? a.path : a.path + path.sep)),
  )
}

/**
 * The folders a confined plugin sees: its own (always) plus the approved requests.
 *
 * @param {object} kernel
 * @param {object} manifest
 * @param {{dataDir: string, sdk: string, cmd: string, config?: object}} o  `config`: plugin config
 * @returns {{ro: string[], rw: string[], net: boolean, pending: object[]}}  `pending`: requests
 *   not mounted because the user has not approved them
 */
export function mounts(kernel, manifest, { dataDir, sdk, cmd, config = {} }) {
  const cfg = kernel.config.plugins?.confine || {}
  const abs = (p) => path.resolve(kernel.root, expandHome(p))
  const req = requestedMounts(kernel, manifest, { config })
  const ok = req.filter((r) => r.approved)
  const ro = [
    manifest.dir,
    sdk,
    ...commandRoots(cmd, manifest.dir),
    ...(cfg.ro || []).map(abs),
    ...ok.filter((r) => r.mode === 'ro').map((r) => r.path),
  ]
  const rw = [dataDir, ...ok.filter((r) => r.mode === 'rw').map((r) => r.path)]
  return {
    ro,
    rw,
    net: (declared(manifest, 'net') || []).length > 0,
    pending: req.filter((r) => !r.approved),
  }
}

/**
 * Why a folder may never be mounted into a plugin, or null when it may: `/` and anything that
 * contains the harness data dir or sits inside it (sessions, blobs, harness.env, every plugin's
 * data), except the plugin's own data dir.
 *
 * Example: refusedMount(kernel, '/')   // 'it contains the harness data dir'
 *
 * @param {object} kernel
 * @param {string} p
 * @param {string} [dataDir]  the plugin's own data dir
 * @returns {string|null}
 */
export function refusedMount(kernel, p, dataDir) {
  const home = path.resolve(kernel.home)
  const abs = path.resolve(p)
  const own = dataDir ? path.resolve(dataDir) : null
  if (own && (abs === own || abs.startsWith(own + path.sep))) {
    return null
  }
  if (abs === '/' || abs === home || home.startsWith(abs + path.sep)) {
    return 'it contains the harness data dir'
  }
  if (abs.startsWith(home + path.sep)) {
    return 'it is inside the harness data dir'
  }
  return null
}

/**
 * Expand a leading "~" to $HOME.
 *
 * @param {string} p
 * @returns {string}
 */
export const expandHome = (p) => String(p).replace(/^~(?=$|\/)/, process.env.HOME || '/')
