/**
 * The Podman sandbox backend: one persistent rootless container per session, commands via
 * `podman exec`. It implements the backend-agnostic `sandbox` contract (docs/SANDBOX_CONTRACT.md):
 * the harness never touches the container's filesystem; files go in and out through `podman exec`.
 *
 * Where /work lives (SANDBOX_WORKSPACE): `volume` (default) a named volume per session, `bind` a host
 * folder per session, `image` the container's own layer (lost when the container stops). What the
 * container's environment looks like (HOME, PATH, pip/npm locations) is the image's and the admin's
 * business: an env file (SANDBOX_ENV_FILE), config `env`, and extra run arguments (SANDBOX_RUN_ARGS).
 *
 * Example:
 *   const engine = createEngine(configFrom(process.env), { egress })
 *   await engine.writeFile('s1', 'main.py', 'print(1+1)')
 *   await engine.exec({ session: 's1', argv: ['python3', 'main.py'] })
 *   // { stdout: '2\n', stderr: '', exitCode: 0, files: [], durationMs: 412, containerStarted: true }
 *   (await engine.readFile('s1', 'main.py')).data.toString()   // 'print(1+1)'
 *   await engine.reset('s1')     // kill the container, keep the files
 *   await engine.destroy('s1')   // kill the container and delete the workspace
 */
import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { num } from '../../kernel/util.js'
import { applyFirewall, proxyAddrFromHosts } from './firewall.js'

/** File extension -> MIME type for files the sandbox wrote. */
export const MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.html': 'text/html',
  '.txt': 'text/plain',
  '.md': 'text/plain',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.log': 'text/plain',
  '.py': 'text/plain',
  '.js': 'text/plain',
  '.ts': 'text/plain',
  '.tsx': 'text/plain',
  '.jsx': 'text/plain',
  '.pdf': 'application/pdf',
}
/**
 * MIME type for a file name (by extension).
 *
 * @param {string} name
 * @returns {string} e.g. "image/png", or "application/octet-stream" when unknown
 */
export const mimeFor = (name) =>
  MIME[path.extname(name).toLowerCase()] || 'application/octet-stream'
/** Directories ignored when listing changed files. */
const SKIP_DIRS = ['node_modules', '__pycache__', '.cache', '.npm', '.git', '.local', '.home']
/** Valid session ids (they become container and volume names). */
const SESSION_RE = /^[A-Za-z0-9_-]{1,64}$/
/** Container label holding the pid of the kernel that created it. */
const OWNER_LABEL = 'chatsbx.owner'
/** Script run inside the container to read one file under the workdir (exit 3 = escape, 4 = missing, 5 = too big). */
const READ_SH =
  'w=$(realpath -e -- "$2") || exit 4; p=$(realpath -e -- "$1") || exit 4; ' +
  'case "$p" in "$w"/*) ;; *) exit 3;; esac; [ -f "$p" ] || exit 4; ' +
  '[ "$(wc -c < "$p")" -le "$3" ] || exit 5; cat -- "$p"'
/** Script run inside the container to write stdin to a file (creating parent folders). */
const WRITE_SH = 'mkdir -p -- "$(dirname -- "$1")" && cat > "$1"'

/**
 * Is a process with this pid running? (pid 0/NaN = unlabelled legacy container: treat as dead)
 *
 * @param {number} pid
 * @returns {boolean}
 */
function isAlive(pid) {
  if (!pid) {
    return false
  }
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

/**
 * Parse extra `podman run` arguments: a JSON array, or words separated by spaces.
 *
 * @param {string|string[]|undefined} value
 * @returns {string[]}
 */
export function parseRunArgs(value) {
  if (Array.isArray(value)) {
    return value.map(String)
  }
  const text = String(value || '').trim()
  if (!text) {
    return []
  }
  if (text.startsWith('[')) {
    return JSON.parse(text).map(String)
  }
  return text.split(/\s+/)
}

/**
 * Build the engine configuration from environment variables (SANDBOX_*), with overrides.
 *
 * @param {object} env  usually process.env
 * @param {object} [over]  explicit values that win over the environment (plugins.config)
 * @returns {object} config (image, limits, workspace, environment, network, timeouts, ...)
 */
export function configFrom(env, over = {}) {
  const cfg = {
    podman: env.SANDBOX_PODMAN || 'podman',
    image: env.SANDBOX_IMAGE || 'localhost/chat-sandbox:latest',
    workdir: env.SANDBOX_WORKDIR || '/work', // the agent's working folder inside the container
    workspace: env.SANDBOX_WORKSPACE || 'volume', // volume | bind | image
    baseDir: path.resolve(env.SANDBOX_DIR || 'sandbox-data'), // host folders for workspace=bind
    volumeOpts: env.SANDBOX_VOLUME_OPTS ?? '', // e.g. "U" (chown to --user) or "Z" (SELinux, bind)
    envFile: env.SANDBOX_ENV_FILE || '', // podman --env-file (KEY=value lines)
    env: {}, // config only: extra KEY: value pairs
    runArgs: parseRunArgs(env.SANDBOX_RUN_ARGS), // extra `podman run` arguments
    readOnly: (env.SANDBOX_READ_ONLY ?? '1') !== '0', // --read-only root filesystem
    tmpfs: env.SANDBOX_TMPFS ?? '/tmp:rw,size=256m', // '' disables
    memory: env.SANDBOX_MEMORY || '2g',
    cpus: env.SANDBOX_CPUS || '2',
    pids: num(env.SANDBOX_PIDS, 512),
    network: env.SANDBOX_NETWORK || 'auto', // auto | none | egress   (never "open")
    egressNetwork: env.SANDBOX_EGRESS_NETWORK || 'pasta', // podman --network when egress is on
    nsenter: env.SANDBOX_NSENTER || 'nsenter',
    nft: env.SANDBOX_NFT || (fs.existsSync('/usr/sbin/nft') ? '/usr/sbin/nft' : 'nft'),
    userns: env.SANDBOX_USERNS ?? '', // '' = podman's default (keep-id breaks the nft lockdown)
    user: env.SANDBOX_USER ?? '', // '' = the image's USER
    init: env.SANDBOX_INIT || 'tini', // tini (in the image) | podman (podman --init) | none
    trackFiles: (env.SANDBOX_TRACK_FILES ?? '1') !== '0', // list changed files after each exec
    timeoutMs: num(env.SANDBOX_TIMEOUT_MS, 60_000),
    maxTimeoutMs: num(env.SANDBOX_MAX_TIMEOUT_MS, 600_000),
    maxOutput: num(env.SANDBOX_MAX_OUTPUT, 64 * 1024), // per stream
    maxDirBytes: num(env.SANDBOX_MAX_DIR_MB, 500) * 1024 * 1024,
    maxReadBytes: num(env.SANDBOX_MAX_READ_MB, 20) * 1024 * 1024,
    idleMs: num(env.SANDBOX_IDLE_MIN, 30) * 60_000, // idle containers are stopped (files are kept)
    mountDir: env.SANDBOX_MOUNT_DIR || '/data', // where read-only data folders appear
    mountLabel: env.SANDBOX_MOUNT_LABEL || 'disable', // SELinux with data mounts: disable | keep
    ...over,
  }
  cfg.runArgs = parseRunArgs(cfg.runArgs)
  if (!['volume', 'bind', 'image'].includes(cfg.workspace)) {
    throw new Error(`SANDBOX_WORKSPACE must be volume, bind or image (got "${cfg.workspace}")`)
  }
  if (!path.posix.isAbsolute(cfg.workdir)) {
    throw new Error(`SANDBOX_WORKDIR must be an absolute path (got "${cfg.workdir}")`)
  }
  return cfg
}

/**
 * Check a path relative to the workdir and return its absolute in-container path.
 *
 * @param {string} workdir
 * @param {string} rel
 * @returns {string}
 * @throws {Error} with `.status` 400 for absolute paths, "..", NUL or empty paths
 */
export function inWorkdir(workdir, rel) {
  rel = String(rel ?? '')
  if (!rel || rel.includes('\0') || rel.startsWith('/') || rel.split('/').includes('..')) {
    throw Object.assign(new Error('Bad path'), { status: 400 })
  }
  return path.posix.join(workdir, rel)
}

/**
 * Create the engine (the "sandbox" service).
 *
 * @param {object} cfg  result of configFrom()
 * @param {{egress?: object, log?: Function, mountsFor?: Function}} [services]  optional egress
 *   service (allowlist proxy), the plugin's logger (podman commands are logged at debug: kernel.log)
 *   and `mountsFor(session)` → `[{host, as}]`: read-only data folders, mounted at
 *   `<mountDir>/<as>`; when they change the container is restarted on its next use (files stay)
 * @returns {object} exec, writeFile, readFile, listFiles, reset, destroy, fork, health, capabilities, ...
 */
export function createEngine(cfg, { egress, log, mountsFor } = {}) {
  const debug = log?.debug || (() => {})
  /**
   * Read-only data folders of a session, checked: `[{host, as}]` (host = absolute real path).
   *
   * @param {string} session
   * @returns {Promise<{host: string, as: string}[]>}
   */
  const mountsOf = async (session) => {
    const list = mountsFor ? await mountsFor(session) : []
    for (const m of list) {
      if (!path.isAbsolute(m.host) || !/^[A-Za-z0-9._-]{1,64}$/.test(m.as) || /[:,]/.test(m.host)) {
        throw new Error(`invalid data folder ${JSON.stringify(m)}`)
      }
    }
    return list
  }
  debug('engine config', {
    podman: cfg.podman,
    image: cfg.image,
    workspace: cfg.workspace,
    workdir: cfg.workdir,
    baseDir: cfg.baseDir,
    network: cfg.network,
    runArgs: cfg.runArgs,
    egress: !!egress,
  })
  /**
   * Run one podman command to completion. stdout is kept as a Buffer (file contents).
   *
   * @param {string[]} args
   * @param {{timeout?: number, input?: string|Buffer, maxBytes?: number}} [opts]
   * @returns {Promise<{code: number, out: string, data: Buffer, err: string}>} out = stdout+stderr as text
   */
  const podman = (args, { timeout = 15_000, input, maxBytes = 64 * 1024 * 1024 } = {}) =>
    new Promise((resolve0) => {
      const t0 = Date.now()
      debug('podman', { args: args.map((a) => a.replace(/^(--env=[^=]+=).*/s, '$1***')).join(' ') })
      /** Resolve and log the outcome. */
      let settled = false
      const resolve = (r) => {
        if (settled) {
          return
        }
        settled = true
        debug('podman done', {
          cmd: args[0],
          code: r.code,
          ms: Date.now() - t0,
          ...(r.code ? { err: r.err.slice(0, 500) } : {}),
        })
        resolve0(r)
      }
      const chunks = []
      let size = 0
      let err = ''
      const c = spawn(cfg.podman, args, {
        stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      })
      const t = setTimeout(() => c.kill('SIGKILL'), timeout)
      c.stdout.on('data', (d) => {
        size += d.length
        if (size <= maxBytes) {
          chunks.push(d)
        }
      })
      c.stderr.on('data', (d) => (err += d))
      c.on('error', (e) => {
        clearTimeout(t)
        const msg = e.code === 'ENOENT' ? `'${cfg.podman}' was not found on PATH` : e.message
        resolve({ code: -1, out: msg, data: Buffer.alloc(0), err: msg })
      })
      c.on('close', (code) => {
        clearTimeout(t)
        const data = Buffer.concat(chunks)
        resolve({ code: code ?? -1, out: data.toString('utf8') + err, data, err })
      })
      if (input !== undefined) {
        c.stdin.on('error', () => {})
        c.stdin.end(input)
      }
    })
  /** Backwards-compatible short form: podmanOnce(args, timeout). */
  const podmanOnce = (args, timeout) => podman(args, { timeout })

  /**
   * Validate a session id.
   *
   * @param {string} session
   * @returns {string}
   * @throws {Error} for an invalid id
   */
  const sid = (session) => {
    if (!SESSION_RE.test(String(session))) {
      throw new Error('invalid session id')
    }
    return String(session)
  }
  /** Container name of a session. */
  const cname = (session) => `chatsbx-${sid(session)}`
  /** Named volume of a session (workspace=volume). */
  const vname = (session) => `chatsbx-ws-${sid(session)}`
  /** Host folder of a session (workspace=bind). */
  const hostDir = (session) => path.join(cfg.baseDir, sid(session))
  const lastUsed = new Map()
  const mountKeys = new Map() // session -> mounts its running container was started with
  const starting = new Map()
  const exclusive = new Map() // per-session lock (exec, file I/O)
  const busy = new Set()

  /**
   * Run `fn` holding the session's lock (exec and file operations do not interleave).
   *
   * @param {string} session
   * @param {() => Promise<any>} fn
   */
  async function locked(session, fn) {
    const prev = exclusive.get(session) || Promise.resolve()
    let release
    const mine = new Promise((r) => (release = r))
    exclusive.set(session, mine)
    await prev
    try {
      return await fn()
    } finally {
      release()
      if (exclusive.get(session) === mine) {
        exclusive.delete(session)
      }
    }
  }

  /** What this backend offers (the harness adapts its prompts and UI to it). */
  function capabilities() {
    return {
      backend: 'podman',
      workdir: cfg.workdir,
      network: cfg.network === 'none' || !egress ? 'none' : 'egress',
      persistentFiles: cfg.workspace !== 'image',
      mounts: cfg.mountDir, // read-only data folders (per session, deps.mountsFor)
    }
  }

  /**
   * Check podman, the image, the env file and (with egress) the firewall tools.
   *
   * @returns {Promise<{ok: boolean, backend: string, version?: string, problems: string[], warnings?: string[]}>}
   */
  async function health() {
    const v = await podmanOnce(['--version'])
    if (v.code !== 0) {
      return { ok: false, backend: 'podman', problems: [`Podman unavailable: ${v.out.trim()}`] }
    }
    const problems = []
    const warnings = []
    const r = await podmanOnce(['image', 'exists', cfg.image])
    if (r.code !== 0) {
      problems.push(`Sandbox image ${cfg.image} is missing. Build it with: npm run sandbox:build`)
    }
    if (cfg.envFile && !fs.existsSync(cfg.envFile)) {
      problems.push(`SANDBOX_ENV_FILE ${cfg.envFile} does not exist`)
    }
    if (cfg.network !== 'none' && egress) {
      const missing = []
      const h = await egress.health().catch((e) => ({ ok: false, problems: [e.message] }))
      missing.push(...(h.ok ? [] : h.problems))
      for (const [cmd, why] of [
        [cfg.nsenter, 'enters the container namespaces'],
        [cfg.nft, 'writes the sandbox firewall'],
      ]) {
        const t = await runs(cmd)
        if (!t) {
          missing.push(`'${cmd}' is not available (it ${why}).`)
        }
      }
      if (cfg.userns) {
        missing.push(
          `SANDBOX_USERNS=${cfg.userns}: nsenter cannot write the firewall in a nested user namespace.`,
        )
      }
      if (missing.length) {
        const target = cfg.network === 'egress' ? problems : warnings
        target.push(
          `Egress unavailable: ${missing.join(' ')}${cfg.network === 'auto' ? ' The sandbox runs with NO network.' : ''}`,
        )
      }
    } else if (cfg.network === 'egress' && !egress) {
      problems.push('SANDBOX_NETWORK=egress but the sandbox-egress plugin is not enabled')
    }
    return {
      ok: problems.length === 0,
      backend: 'podman',
      version: v.out.trim(),
      problems,
      warnings,
    }
  }

  /**
   * Does a host command run? (`<cmd> --version` exits 0)
   *
   * @param {string} cmd
   * @returns {Promise<boolean>}
   */
  function runs(cmd) {
    return new Promise((resolve) => {
      const c = spawn(cmd, ['--version'], { stdio: 'ignore' })
      c.on('error', () => resolve(false))
      c.on('close', (code) => resolve(code === 0))
    })
  }

  /**
   * Network settings for a new container. Without egress (or SANDBOX_NETWORK=none): no network.
   *
   * @returns {Promise<{net: string, env: string[], proxy: object|null, warning?: string}>}
   */
  async function networkFor() {
    const none = { net: 'none', env: [], proxy: null }
    if (cfg.network === 'none' || !egress) {
      return none
    }
    try {
      const proxy = await egress.proxy()
      const env = Object.entries(proxy.env || {}).map(([key, value]) => `--env=${key}=${value}`)
      return { net: cfg.egressNetwork, env, proxy }
    } catch (error) {
      if (cfg.network === 'egress') {
        throw new Error(`Sandbox egress unavailable: ${error.message}`)
      }
      return { ...none, warning: error.message }
    }
  }

  /**
   * Confirm the container is still there shortly after `podman run -d`.
   *
   * @param {string} name
   * @throws {Error} with a hint when it exited at once
   */
  async function verifyRunning(name) {
    await new Promise((resolve) => setTimeout(resolve, 400))
    const exists = await podmanOnce(['container', 'exists', name])
    if (exists.code === 0) {
      return
    }
    const prefix = cfg.init === 'tini' ? 'tini -- ' : ''
    throw new Error(
      `The sandbox container exited right after starting. Likely the image lacks \`${cfg.init === 'tini' ? 'tini' : 'sleep'}\` ` +
        `or has an incompatible ENTRYPOINT. Reproduce: ${cfg.podman} run --rm --entrypoint= ${cfg.image} ${prefix}sleep 1 ` +
        '(try SANDBOX_INIT=podman if tini is missing)',
    )
  }

  /**
   * Restrict a new container's network to the egress proxy (nftables in its namespace, written
   * from the host). Fails closed: on any error the container is killed and removed.
   *
   * @param {string} name  container name
   * @param {object} proxy  from egress.proxy(): {host, addr, port}
   * @throws {Error} after killing the container
   */
  async function lockdown(name, proxy) {
    try {
      const inspect = await podmanOnce(['inspect', '--format', '{{.State.Pid}}', name])
      const pid = inspect.out.trim()
      if (inspect.code !== 0 || !/^[1-9]\d*$/.test(pid)) {
        throw new Error(`cannot find the container's pid: ${inspect.out.trim()}`)
      }
      let addr = proxy.addr
      if (!addr) {
        const hosts = await podmanOnce(['exec', name, 'cat', '/etc/hosts'])
        addr = hosts.code === 0 ? proxyAddrFromHosts(hosts.out, proxy.host) : null
        if (!addr) {
          throw new Error(
            `${proxy.host} is not in the container's /etc/hosts; set SANDBOX_EGRESS_PROXY_ADDR`,
          )
        }
      }
      await applyFirewall({ pid, addr, port: proxy.port, nsenter: cfg.nsenter, nft: cfg.nft })
    } catch (error) {
      await podmanOnce(['kill', '--signal=KILL', name], 10_000)
      await podmanOnce(['rm', '-f', name], 10_000)
      throw new Error(`Sandbox network lockdown failed, container removed: ${error.message}`)
    }
  }

  /**
   * The `--volume` argument for the session's workspace (none for workspace=image).
   *
   * @param {string} session
   * @returns {Promise<string[]>}
   */
  async function workspaceArgs(session) {
    const opts = cfg.volumeOpts ? `:${cfg.volumeOpts}` : ''
    if (cfg.workspace === 'volume') {
      return [`--volume=${vname(session)}:${cfg.workdir}${opts}`]
    }
    if (cfg.workspace === 'bind') {
      const dir = hostDir(session)
      await fsp.mkdir(dir, { recursive: true, mode: 0o700 })
      return [`--volume=${dir}:${cfg.workdir}${opts || ':Z'}`]
    }
    return []
  }

  /**
   * Make sure the session's container is running (start it if needed). Concurrent callers share
   * one start.
   *
   * @param {string} session
   * @returns {Promise<{started: boolean}>} whether this call started a new container
   */
  async function ensure(session) {
    const name = cname(session)
    const inflight = starting.get(session)
    if (inflight) {
      return inflight
    }
    const p = (async () => {
      const mounts = await mountsOf(session)
      const key = JSON.stringify(mounts)
      const e = await podmanOnce(['container', 'exists', name])
      if (e.code === 0) {
        if ((mountKeys.get(session) ?? '[]') === key) {
          return { started: false }
        }
        // the session's data folders changed: mounts are fixed at `run`, so restart (files stay)
        log?.info?.(`restarting the sandbox of ${session}: data folders changed`)
        await killContainer(session)
      }
      const network = await networkFor()
      const args = [
        'run',
        '-d',
        '--rm',
        `--name=${name}`,
        '--pull=never',
        `--network=${network.net}`,
        `--label=${OWNER_LABEL}=${process.pid}`, // lets cleanupStale tell our containers from another kernel's
        '--entrypoint=', // ignore the image's ENTRYPOINT (CUDA/ML images wrap or break our command)
        ...(cfg.readOnly ? ['--read-only'] : []),
        ...(cfg.tmpfs ? [`--tmpfs=${cfg.tmpfs}`] : []),
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        `--pids-limit=${cfg.pids}`,
        `--memory=${cfg.memory}`,
        `--memory-swap=${cfg.memory}`,
        `--cpus=${cfg.cpus}`,
        '--ulimit=fsize=1073741824',
        '--ulimit=nofile=1024',
        ...(cfg.userns ? [`--userns=${cfg.userns}`] : []),
        ...(cfg.user ? [`--user=${cfg.user}`] : []),
        ...(cfg.init === 'podman' ? ['--init'] : []),
        ...(await workspaceArgs(session)),
        ...mounts.map((m) => `--volume=${m.host}:${cfg.mountDir}/${m.as}:ro`),
        ...(mounts.length && cfg.mountLabel === 'disable' ? ['--security-opt=label=disable'] : []),
        `--workdir=${cfg.workdir}`,
        ...(cfg.envFile ? [`--env-file=${cfg.envFile}`] : []),
        ...Object.entries(cfg.env || {}).map(([key, value]) => `--env=${key}=${value}`),
        ...network.env,
        ...cfg.runArgs,
        cfg.image,
        ...(cfg.init === 'tini' ? ['tini', '--'] : []),
        'sleep',
        'infinity',
      ]
      const r = await podmanOnce(args, 60_000)
      if (r.code !== 0) {
        throw new Error(`Could not start the sandbox container: ${r.out.trim().split('\n').pop()}`)
      }
      await verifyRunning(name)
      if (network.proxy) {
        await lockdown(name, network.proxy)
      }
      mountKeys.set(session, key)
      return { started: true }
    })().finally(() => starting.delete(session))
    starting.set(session, p)
    return p
  }

  /**
   * Kill and remove the session's container (the workspace stays, except for workspace=image).
   *
   * @param {string} session
   */
  const killContainer = async (session) => {
    const name = cname(session)
    mountKeys.delete(session)
    await podmanOnce(['kill', '--signal=KILL', name], 10_000)
    await podmanOnce(['rm', '-f', name], 10_000)
  }

  /**
   * List files under the workdir (depth 4, at most 2000) via `find` in the container. Needs GNU
   * find (-printf); returns an empty listing if the image's find cannot do it.
   *
   * @param {string} session
   * @param {string} [dir]  folder relative to the workdir ('.' = all)
   * @returns {Promise<{files: Map<string, {size: number, sig: string}>, total: number}>}
   */
  async function snapshot(session, dir = '.') {
    const root = dir === '.' ? cfg.workdir : inWorkdir(cfg.workdir, dir)
    const prune = SKIP_DIRS.flatMap((d, i) => (i ? ['-o', '-name', d] : ['-name', d]))
    const r = await podman([
      'exec',
      cname(session),
      'find',
      root,
      '-maxdepth',
      '4',
      '(',
      ...prune,
      ')',
      '-prune',
      '-o',
      '-type',
      'f',
      '-printf',
      '%P\\t%s\\t%T@\\n',
    ])
    const files = new Map()
    let total = 0
    if (r.code !== 0 && !r.data.length) {
      return { files, total }
    }
    for (const line of r.data.toString('utf8').split('\n')) {
      const [rel, size, mtime] = line.split('\t')
      if (!rel || files.size >= 2000) {
        continue
      }
      const n = Number(size) || 0
      total += n
      files.set(rel, { size: n, sig: `${n}:${mtime}` })
    }
    return { files, total }
  }

  /**
   * List files in the workspace.
   *
   * @param {string} session
   * @param {string} [dir]  folder relative to the workdir
   * @returns {Promise<{path: string, size: number, mime: string}[]>}
   */
  async function listFiles(session, dir = '.') {
    return locked(session, async () => {
      await ensure(session)
      const { files } = await snapshot(session, dir)
      return [...files].map(([rel, f]) => ({ path: rel, size: f.size, mime: mimeFor(rel) }))
    })
  }

  /**
   * Write a file into the workspace (parent folders are created). Runs inside the container, as
   * the container's user.
   *
   * @param {string} session
   * @param {string} rel  path relative to the workdir
   * @param {string|Buffer} data
   */
  async function writeFile(session, rel, data) {
    const full = inWorkdir(cfg.workdir, rel)
    return locked(session, async () => {
      await ensure(session)
      lastUsed.set(session, Date.now())
      const r = await podman(['exec', '-i', cname(session), 'sh', '-c', WRITE_SH, 'sh', full], {
        input: data,
        timeout: 60_000,
      })
      if (r.code !== 0) {
        throw new Error(`Could not write ${rel} in the sandbox: ${r.err.trim()}`)
      }
    })
  }

  /**
   * Read a workspace file (rejects traversal, symlink escapes out of the workdir, oversize files).
   *
   * @param {string} session
   * @param {string} rel  path relative to the workdir
   * @returns {Promise<{data: Buffer, size: number, mime: string}>}
   * @throws {Error} with `.status` 400, 403, 404 or 413
   */
  async function readFile(session, rel) {
    const full = inWorkdir(cfg.workdir, rel)
    return locked(session, async () => {
      await ensure(session)
      const r = await podman(
        [
          'exec',
          cname(session),
          'sh',
          '-c',
          READ_SH,
          'sh',
          full,
          cfg.workdir,
          String(cfg.maxReadBytes),
        ],
        { timeout: 60_000, maxBytes: cfg.maxReadBytes },
      )
      const status = { 3: 403, 4: 404, 5: 413 }[r.code]
      if (r.code !== 0) {
        throw Object.assign(new Error(status ? 'Not readable' : r.err.trim() || 'Read failed'), {
          status: status || 500,
        })
      }
      return { data: r.data, size: r.data.length, mime: mimeFor(full) }
    })
  }

  /**
   * Run a command in the session's container. Calls for one session are serialised.
   *
   * @param {object} options
   * @param {string} options.session
   * @param {string[]} options.argv  command and arguments (no shell unless you pass bash -c)
   * @param {string|Buffer} [options.stdin]  fed to the command's standard input
   * @param {Object<string, string>} [options.env]  extra environment variables
   * @param {string} [options.cwd]  working folder relative to the workdir
   * @param {number} [options.timeoutMs]  default from config; a timeout kills the container
   * @param {(chunk: {stream: string, text: string}) => void} [options.onOutput]  live output
   * @param {AbortSignal} [options.signal]  aborting kills the container
   * @returns {Promise<{stdout: string, stderr: string, exitCode: number|null, timedOut: boolean,
   *   aborted: boolean, truncated: boolean, durationMs: number, files: object[], containerStarted?: boolean}>}
   */
  async function exec({
    session,
    argv,
    stdin,
    env = {},
    cwd,
    timeoutMs,
    onOutput = () => {},
    signal,
  }) {
    if (!Array.isArray(argv) || !argv.length || argv.some((a) => typeof a !== 'string')) {
      throw new Error('argv must be a non-empty array of strings')
    }
    const workdir = cwd ? inWorkdir(cfg.workdir, cwd) : cfg.workdir
    return locked(session, () =>
      execLocked({ session, argv, stdin, env, workdir, timeoutMs, onOutput, signal }),
    )
  }

  /**
   * The body of exec() once the session lock is held: run, stream, list changed files.
   * Takes and returns the same values as exec() (with `workdir` resolved).
   */
  async function execLocked({ session, argv, stdin, env, workdir, timeoutMs, onOutput, signal }) {
    const res = {
      stdout: '',
      stderr: '',
      truncated: false,
      timedOut: false,
      aborted: false,
      exitCode: null,
    }
    if (signal?.aborted) {
      return { ...res, aborted: true, durationMs: 0, files: [] }
    }
    const c = await ensure(session)
    lastUsed.set(session, Date.now())
    const before = cfg.trackFiles ? await snapshot(session) : null
    if (before && before.total > cfg.maxDirBytes) {
      throw new Error(
        `This session's workspace is ${(before.total / 1048576).toFixed(0)} MB (limit ${cfg.maxDirBytes / 1048576} MB). Delete files in ${cfg.workdir} to continue.`,
      )
    }
    const limit = Math.min(timeoutMs || cfg.timeoutMs, cfg.maxTimeoutMs)
    const started = Date.now()
    busy.add(session)
    try {
      await runProcess()
    } finally {
      busy.delete(session)
    }
    lastUsed.set(session, Date.now())
    const changed = []
    if (before && !res.timedOut && !res.aborted) {
      const after = await snapshot(session)
      for (const [rel, f] of after.files) {
        const b = before.files.get(rel)
        if (!b || b.sig !== f.sig) {
          changed.push({ path: rel, size: f.size, mime: mimeFor(rel) })
        }
      }
    }
    return {
      ...res,
      durationMs: Date.now() - started,
      files: changed.slice(0, 50),
      containerStarted: c.started,
    }

    /** Spawn `podman exec`, stream output into `res`, enforce the time limit and abort. */
    async function runProcess() {
      if (signal?.aborted) {
        res.aborted = true // aborted while the workspace was being listed
        return
      }
      const args = [
        'exec',
        ...(stdin !== undefined ? ['-i'] : []),
        `--workdir=${workdir}`,
        ...Object.entries(env).map(([k, v]) => `--env=${k}=${v}`),
        cname(session),
        ...argv,
      ]
      debug('podman exec', {
        session,
        argv: argv.join(' '),
        env: Object.keys(env).join(',') || '-',
      })
      const child = spawn(cfg.podman, args, {
        stdio: [stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      })
      if (stdin !== undefined) {
        child.stdin.on('error', () => {})
        child.stdin.end(stdin)
      }
      let killing = null
      /** Stop the container (individual exec'd processes cannot be targeted) and the exec client. */
      const kill = () => {
        if (killing) {
          return
        }
        killing = killContainer(session).catch(() => {})
        setTimeout(() => child.kill('SIGKILL'), 3000).unref()
      }
      const timer = setTimeout(() => {
        res.timedOut = true
        kill()
      }, limit)
      /** The caller aborted: mark the result and stop. */
      const onAbort = () => {
        res.aborted = true
        kill()
      }
      signal?.addEventListener('abort', onAbort, { once: true })

      /** Copy a child output stream into the result (capped), reporting chunks as they arrive. */
      const pump = (stream, key) => {
        const dec = new StringDecoder('utf8')
        stream.on('data', (buf) => {
          const text = dec.write(buf)
          if (!text) {
            return
          }
          const room = cfg.maxOutput - res[key].length
          if (room > 0) {
            const kept = text.slice(0, room)
            res[key] += kept
            onOutput({ stream: key, text: kept })
            if (kept.length < text.length) {
              res.truncated = true
            }
          } else {
            res.truncated = true
          }
        })
      }
      pump(child.stdout, 'stdout')
      pump(child.stderr, 'stderr')

      await new Promise((resolve) => {
        let spawnFailed = false
        child.on('error', (err) => {
          spawnFailed = true
          res.stderr +=
            err.code === 'ENOENT' ? `'${cfg.podman}' was not found on PATH\n` : `${err.message}\n`
          res.exitCode = -1
          resolve()
        })
        child.on('close', (code) => {
          if (!spawnFailed) {
            res.exitCode = code
          }
          resolve()
        })
      })
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      await killing // the next call must not find a half-removed container
    }
  }

  /**
   * Copy a workspace to a new session (used when a session is forked). Skipped when the source
   * does not exist or exceeds the size limit; nothing to copy for workspace=image.
   *
   * @param {string} from  parent session
   * @param {string} to  child session
   */
  async function fork(from, to) {
    if (cfg.workspace === 'bind') {
      const src = hostDir(from)
      if (!fs.existsSync(src)) {
        return
      }
      await fsp.cp(src, hostDir(to), { recursive: true, verbatimSymlinks: true })
      return
    }
    if (cfg.workspace !== 'volume') {
      return
    }
    if ((await podmanOnce(['volume', 'exists', vname(from)])).code !== 0) {
      return
    }
    await podmanOnce(['volume', 'create', vname(to)])
    const r = await podmanOnce(
      [
        'run',
        '--rm',
        '--pull=never',
        '--network=none',
        '--entrypoint=',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        `--volume=${vname(from)}:/from:ro`,
        `--volume=${vname(to)}:/to`,
        cfg.image,
        'cp',
        '-a',
        '/from/.',
        '/to/',
      ],
      120_000,
    )
    if (r.code !== 0) {
      throw new Error(`Could not copy the workspace for the fork: ${r.out.trim()}`)
    }
  }
  /** Kill the container but keep the files (it restarts on the next call). */
  const reset = (session) => killContainer(session)
  /**
   * Kill the container and delete the workspace.
   *
   * @param {string} session
   */
  async function destroy(session) {
    await killContainer(session)
    if (cfg.workspace === 'volume') {
      await podmanOnce(['volume', 'rm', '-f', vname(session)])
    } else if (cfg.workspace === 'bind') {
      await fsp.rm(hostDir(session), { recursive: true, force: true })
    }
  }

  /**
   * Housekeeping at start: remove containers left behind by a previous kernel process.
   * Containers carry the pid of the kernel that created them; only those whose kernel is gone are
   * removed, so a second kernel (dev server + REPL, tests) does not wipe the first one's containers.
   */
  async function cleanupStale() {
    const format = `{{.Names}} {{index .Labels "${OWNER_LABEL}"}}`
    const r = await podmanOnce(['ps', '-a', '--filter', 'name=chatsbx-', '--format', format])
    if (r.code !== 0) {
      return
    }
    for (const line of r.out.split('\n')) {
      const [name, pid] = line.trim().split(/\s+/)
      if (name && !isAlive(Number(pid))) {
        await podmanOnce(['rm', '-f', name])
      }
    }
  }
  /** Every minute: stop containers that have been idle longer than the configured time. */
  const reaper = setInterval(() => {
    for (const [s, t] of lastUsed) {
      if (Date.now() - t > cfg.idleMs && !busy.has(s)) {
        lastUsed.delete(s)
        killContainer(s).catch(() => {})
      }
    }
  }, 60_000)
  reaper.unref()
  /** Stop the reaper and kill all containers this engine used. */
  const stop = async () => {
    clearInterval(reaper)
    for (const s of lastUsed.keys()) {
      await killContainer(s).catch(() => {})
    }
  }

  /**
   * Kill every running container this engine started, keeping files; each starts again (with the
   * current settings) on its next use.
   *
   * @returns {Promise<number>}  containers restarted
   */
  async function restartAll() {
    const ids = [...lastUsed.keys()].filter((s) => !busy.has(s))
    for (const s of ids) {
      lastUsed.delete(s)
      await killContainer(s).catch(() => {})
    }
    return ids.length
  }

  /**
   * Start a long-lived process in the session's container with pipes for stdin/stdout/stderr
   * (`podman exec -i`, no TTY). It does not take the session lock and has no timeout: the caller
   * owns it and calls kill(). It dies with the container (idle stop, Restart sandbox, release,
   * a timed-out exec). Activity on its pipes counts as use for the idle timer.
   *
   * @param {string} session
   * @param {string[]} argv
   * @param {{env?: Object<string,string>, cwd?: string}} [options]
   * @returns {Promise<{stdin: import('node:stream').Writable, stdout: import('node:stream').Readable,
   *   stderr: import('node:stream').Readable, kill: () => void, exited: Promise<number|null>}>}
   */
  async function spawnProcess(session, argv, { env = {}, cwd } = {}) {
    if (!Array.isArray(argv) || !argv.length || argv.some((a) => typeof a !== 'string')) {
      throw new Error('argv must be a non-empty array of strings')
    }
    const workdir = cwd ? inWorkdir(cfg.workdir, cwd) : cfg.workdir
    await locked(session, () => ensure(session))
    lastUsed.set(session, Date.now())
    const args = [
      'exec',
      '-i',
      `--workdir=${workdir}`,
      ...Object.entries(env).map(([k, v]) => `--env=${k}=${v}`),
      cname(session),
      ...argv,
    ]
    debug('podman exec (spawn)', { session, argv: argv.join(' ') })
    const child = spawn(cfg.podman, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    const touch = () => lastUsed.has(session) && lastUsed.set(session, Date.now())
    child.stdout.on('data', touch)
    child.stdin.on('error', () => {})
    const write = child.stdin.write.bind(child.stdin)
    child.stdin.write = (...a) => {
      touch()
      return write(...a)
    }
    const exited = new Promise((resolve) => {
      child.on('error', () => resolve(-1))
      child.on('close', (code) => resolve(code))
    })
    return {
      stdin: child.stdin,
      stdout: child.stdout,
      stderr: child.stderr,
      kill: () => child.kill('SIGKILL'),
      exited,
    }
  }

  /**
   * Stop a session's container but keep its files (archived chats).
   *
   * @param {string} session
   */
  async function release(session) {
    lastUsed.delete(session)
    await killContainer(session)
  }

  return {
    capabilities,
    health,
    release,
    restartAll,
    exec,
    spawn: spawnProcess,
    writeFile,
    readFile,
    listFiles,
    reset,
    destroy,
    fork,
    cleanupStale,
    stop,
    volumeName: vname,
    hostDir,
  }
}
