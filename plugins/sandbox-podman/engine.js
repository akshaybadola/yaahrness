/**
 * The Podman sandbox engine: one persistent rootless container per session, commands via
 * `podman exec`, workspace bind-mounted at /work (see docs/SANDBOX_CONTRACT.md).
 *
 * Example:
 *   const engine = createEngine(configFrom(process.env), { egress })
 *   await engine.exec({ session: 's1', argv: ['python3', '-c', 'print(1+1)'] })
 *   // { stdout: '2\n', stderr: '', exitCode: 0, files: [], durationMs: 412, containerStarted: true }
 *   await engine.reset('s1')     // kill the container, keep the files
 *   await engine.destroy('s1')   // kill the container and delete the workspace
 */
import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { num, within } from '../../kernel/util.js'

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
const SKIP_DIRS = new Set(['node_modules', '__pycache__', '.cache', '.npm', '.home', '.git'])
/** Valid session ids (they become container and directory names). */
const SESSION_RE = /^[A-Za-z0-9_-]{1,64}$/
/** Container label holding the pid of the kernel that created it. */
const OWNER_LABEL = 'chatsbx.owner'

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
 * Build the engine configuration from environment variables (SANDBOX_*), with overrides.
 *
 * @param {object} env  usually process.env
 * @param {object} [over]  explicit values that win over the environment
 * @returns {object} config (image, limits, network mode, user, timeouts, ...)
 */
export function configFrom(env, over = {}) {
  return {
    podman: env.SANDBOX_PODMAN || 'podman',
    image: env.SANDBOX_IMAGE || 'localhost/chat-sandbox:latest',
    baseDir: path.resolve(env.SANDBOX_DIR || 'sandbox-data'),
    memory: env.SANDBOX_MEMORY || '2g',
    cpus: env.SANDBOX_CPUS || '2',
    pids: num(env.SANDBOX_PIDS, 512),
    network: env.SANDBOX_NETWORK || 'auto', // auto | none | egress   (never "open"; egress decides the podman --network)
    userns: env.SANDBOX_USERNS ?? 'keep-id', // '' disables
    user:
      env.SANDBOX_USER ||
      (process.getuid ? `${process.getuid()}:${process.getgid()}` : '1000:1000'), // uid:gid inside the container; default = you (with keep-id it is the same uid on the host)
    init: env.SANDBOX_INIT || 'tini', // tini (in the image) | podman (podman --init; image needs no tini) | none
    timeoutMs: num(env.SANDBOX_TIMEOUT_MS, 60_000),
    maxTimeoutMs: num(env.SANDBOX_MAX_TIMEOUT_MS, 600_000),
    maxOutput: num(env.SANDBOX_MAX_OUTPUT, 64 * 1024), // per stream
    maxDirBytes: num(env.SANDBOX_MAX_DIR_MB, 500) * 1024 * 1024,
    idleMs: num(env.SANDBOX_IDLE_MIN, 30) * 60_000, // idle containers are stopped (workspace is kept)
    ...over,
  }
}

/**
 * Create the engine. One long-lived container per session (`podman run -d ... sleep infinity`),
 * commands via `podman exec`. Files persist (workspace dir mounted at /work, HOME lives there too, so
 * `pip install --user` etc. persist); processes die with the container: on timeout, Stop, or when
 * idle. It is restarted on the next call.
 *
 * @param {object} cfg  result of configFrom()
 * @param {{egress?: object}} [services]  optional egress service for network access
 * @returns {object} the "sandbox" service (exec, readFile, writeFiles, reset, destroy, ...)
 */
export function createEngine(cfg, { egress } = {}) {
  /**
   * Run one podman command to completion and capture stdout+stderr together.
   *
   * @param {string[]} args
   * @param {number} [timeout]  milliseconds before the command is killed
   * @returns {Promise<{code: number, out: string}>}
   */
  const podmanOnce = (args, timeout = 15_000) =>
    new Promise((resolve) => {
      let out = ''
      const c = spawn(cfg.podman, args, { stdio: ['ignore', 'pipe', 'pipe'] })
      const t = setTimeout(() => c.kill('SIGKILL'), timeout)
      c.stdout.on('data', (d) => (out += d))
      c.stderr.on('data', (d) => (out += d))
      c.on('error', (err) => {
        clearTimeout(t)
        resolve({
          code: -1,
          out: err.code === 'ENOENT' ? `'${cfg.podman}' was not found on PATH` : err.message,
        })
      })
      c.on('close', (code) => {
        clearTimeout(t)
        resolve({ code, out })
      })
    })

  /**
   * Host directory of a session's workspace.
   *
   * @param {string} session
   * @returns {string}
   * @throws {Error} for an invalid session id (path traversal guard)
   */
  const wsDir = (session) => {
    if (!SESSION_RE.test(String(session))) {
      throw new Error('invalid session id')
    }
    return path.join(cfg.baseDir, String(session))
  }
  /** Container name of a session. */
  const cname = (session) => `chatsbx-${session}`
  const lastUsed = new Map()
  const starting = new Map()
  const exclusive = new Map() // per-session exec lock
  const busy = new Set()

  /**
   * Check podman, the image, the user/userns settings and the egress service.
   *
   * @returns {Promise<{ok: boolean, backend: string, version?: string, problems: string[], warnings?: string[]}>}
   */
  async function health() {
    const v = await podmanOnce(['--version'])
    if (v.code !== 0) {
      return { ok: false, backend: 'podman', problems: [`Podman unavailable: ${v.out.trim()}`] }
    }
    const problems = []
    const r = await podmanOnce(['image', 'exists', cfg.image])
    if (r.code !== 0) {
      problems.push(`Sandbox image ${cfg.image} is missing. Build it with: npm run sandbox:build`)
    }
    const warnings = []
    if (/^0(:|$)/.test(String(cfg.user))) {
      warnings.push(
        'The sandbox would run as root inside the container (uid 0). Run the kernel as a normal user, or set SANDBOX_USER=<uid>:<gid>.',
      )
    }
    if (!cfg.userns && String(cfg.user).split(':')[0] !== '0') {
      warnings.push(
        'SANDBOX_USERNS is empty: the unprivileged user may not be able to write the workspace. Use keep-id.',
      )
    }
    if (cfg.network !== 'none' && egress) {
      const h = await egress.health().catch((e) => ({ ok: false, problems: [e.message] }))
      if (!h.ok) {
        const target = cfg.network === 'egress' ? problems : warnings
        target.push(
          `Egress proxy unavailable: ${h.problems.join(' ')}${cfg.network === 'auto' ? ' — the sandbox runs with NO network.' : ''}`,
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
   * List the files under a directory (depth 4, at most 2000 files) with sizes and signatures,
   * used to detect which files a command wrote.
   *
   * @param {string} dir
   * @returns {Promise<{files: Map<string, {size: number, sig: string}>, total: number}>}
   */
  async function snapshot(dir) {
    const files = new Map()
    let total = 0
    /** Recursive directory walk that fills `files` and `total`. */
    async function walk(d, depth) {
      let ents
      try {
        ents = await fsp.readdir(d, { withFileTypes: true })
      } catch {
        return
      }
      for (const ent of ents) {
        const full = path.join(d, ent.name)
        if (ent.isSymbolicLink()) {
          continue
        }
        if (ent.isDirectory()) {
          if (depth < 4 && !SKIP_DIRS.has(ent.name)) {
            await walk(full, depth + 1)
          }
        } else if (ent.isFile() && files.size < 2000) {
          const st = await fsp.lstat(full)
          total += st.size
          files.set(path.relative(dir, full).split(path.sep).join('/'), {
            size: st.size,
            sig: `${st.size}:${st.mtimeMs}`,
          })
        }
      }
    }
    await walk(dir, 0)
    return { files, total }
  }

  /**
   * What the container needs for network access, from the optional "egress" service.
   * Without egress (or SANDBOX_NETWORK=none) the container has no network at all.
   *
   * @param {string} session
   * @returns {Promise<{net: string, env: string[], args: string[], start: string[][], ready: string[]|null,
   *   attach: Function|null, warning?: string}>}  env = ['--env=K=V'...], args = extra `podman run`
   *   args, start = commands to run with `exec -d`, ready = command polled until it exits 0,
   *   attach = called with {name, pid, exec} after start and before anything runs (e.g. a firewall)
   */
  async function networkFor(session) {
    const none = { net: 'none', env: [], args: [], start: [], ready: null, attach: null }
    if (cfg.network === 'none' || !egress) {
      return none
    }
    try {
      const setup = await egress.network(session)
      return {
        net: setup.network,
        env: Object.entries(setup.env || {}).map(([key, value]) => `--env=${key}=${value}`),
        args: setup.args || [],
        start: setup.start || [],
        ready: setup.ready || null,
        attach: setup.attach || null,
      }
    } catch (error) {
      if (cfg.network === 'egress') {
        throw new Error(`Egress proxy unavailable: ${error.message}`)
      }
      return { ...none, warning: error.message }
    }
  }

  /**
   * `podman run -d` succeeds even if PID 1 dies at once (missing tini/sleep, bad entrypoint). With
   * --rm the container then vanishes, so check it is still there shortly afterwards and explain the
   * likely causes.
   *
   * @param {string} name  container name
   * @throws {Error} when the container is already gone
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
   * Run the egress `attach` hook (e.g. the nft lockdown) on a new container. Fails closed: if the
   * hook throws, the container is killed so it never runs with an unrestricted network.
   *
   * @param {string} name  container name
   * @param {{attach: Function|null}} network  result of networkFor()
   * @throws {Error} when the hook fails (after killing the container)
   */
  async function attachNetwork(name, network) {
    if (!network.attach) {
      return
    }
    try {
      const inspect = await podmanOnce(['inspect', '--format', '{{.State.Pid}}', name])
      const pid = inspect.out.trim()
      if (inspect.code !== 0 || !/^[1-9]\d*$/.test(pid)) {
        throw new Error(`cannot find the container's pid: ${inspect.out.trim()}`)
      }
      await network.attach({
        name,
        pid,
        /** Run a command in the container (used to read /etc/hosts). */
        exec: (argv) => podmanOnce(['exec', name, ...argv]),
      })
    } catch (error) {
      await podmanOnce(['kill', '--signal=KILL', name], 10_000)
      await podmanOnce(['rm', '-f', name], 10_000)
      throw new Error(`Sandbox network lockdown failed, container removed: ${error.message}`)
    }
  }

  /**
   * Start background helpers inside a new container (for egress: the forwarder) and wait until
   * they answer.
   *
   * @param {string} name  container name
   * @param {{start: string[][], ready: string[]|null}} network  result of networkFor()
   * @throws {Error} when a helper cannot start or does not become ready within 5 s
   */
  async function startSidecars(name, network) {
    for (const argv of network.start) {
      const r = await podmanOnce(['exec', '-d', name, ...argv])
      if (r.code !== 0) {
        throw new Error(
          `Could not start ${argv[0]} ${argv[1] || ''} in the sandbox: ${r.out.trim()}`,
        )
      }
    }
    if (!network.ready) {
      return
    }
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const probe = await podmanOnce(['exec', name, ...network.ready])
      if (probe.code === 0) {
        return
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error('The sandbox network helper did not become ready (is python3 in the image?)')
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
      const dir = wsDir(session)
      await fsp.mkdir(path.join(dir, '.home'), { recursive: true, mode: 0o700 })
      const e = await podmanOnce(['container', 'exists', name])
      if (e.code === 0) {
        return { started: false }
      }
      const network = await networkFor(session)
      const args = [
        'run',
        '-d',
        '--rm',
        `--name=${name}`,
        '--pull=never',
        `--network=${network.net}`,
        `--label=${OWNER_LABEL}=${process.pid}`, // lets cleanupStale tell our containers from another kernel's
        '--entrypoint=', // ignore the image's ENTRYPOINT (CUDA/ML images wrap or break our command)
        // '--read-only',
        '--tmpfs=/tmp:rw,size=256m',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        `--pids-limit=${cfg.pids}`,
        `--memory=${cfg.memory}`,
        `--memory-swap=${cfg.memory}`,
        `--cpus=${cfg.cpus}`,
        '--ulimit=fsize=1073741824',
        '--ulimit=nofile=1024',
        // ...(cfg.userns ? [`--userns=${cfg.userns}`] : []),
        `--user=${cfg.user}`, // never run as the image's USER (the image builds as root)
        ...(cfg.init === 'podman' ? ['--init'] : []),
        `--volume=${dir}:/work:rw,Z`,
        '--workdir=/work',
        // '--env=HOME=/work/.home',
        // '--env=PIP_USER=1',
        // '--env=PIP_BREAK_SYSTEM_PACKAGES=1',
        // '--env=PYTHONUSERBASE=/work/.home/.local',
        // '--env=NPM_CONFIG_PREFIX=/work/.home/.npm-global',
        // '--env=NPM_CONFIG_CACHE=/work/.home/.npm',
        '--env=PYTHONDONTWRITEBYTECODE=1',
        '--env=MPLBACKEND=Agg',
        // '--env=PATH=/work/.home/.local/bin:/work/.home/.npm-global/bin:/node_modules/.bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        ...network.env,
        ...network.args,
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
      await attachNetwork(name, network)
      await startSidecars(name, network)
      return { started: true }
    })().finally(() => starting.delete(session))
    starting.set(session, p)
    return p
  }

  /**
   * Kill and remove the session's container (the workspace files stay).
   *
   * @param {string} session
   */
  const killContainer = async (session) => {
    const name = cname(session)
    await podmanOnce(['kill', '--signal=KILL', name], 10_000)
    await podmanOnce(['rm', '-f', name], 10_000)
  }

  /**
   * Run a command in the session's container. Calls for one session are serialised.
   *
   * @param {object} options
   * @param {string} options.session
   * @param {string[]} options.argv  command and arguments (no shell unless you pass bash -c)
   * @param {Object<string, string>} [options.files]  files to write into /work first
   * @param {Object<string, string>} [options.env]  extra environment variables
   * @param {number} [options.timeoutMs]  default from config; a timeout kills the container
   * @param {(chunk: {stream: string, text: string}) => void} [options.onOutput]  live output
   * @param {AbortSignal} [options.signal]  aborting kills the container
   * @returns {Promise<{stdout: string, stderr: string, exitCode: number|null, timedOut: boolean,
   *   aborted: boolean, truncated: boolean, durationMs: number, files: object[], containerStarted?: boolean}>}
   */
  async function exec({
    session,
    argv,
    files = {},
    env = {},
    timeoutMs,
    onOutput = () => {},
    signal,
  }) {
    const prev = exclusive.get(session) || Promise.resolve()
    let release
    exclusive.set(session, new Promise((r) => (release = r)))
    await prev
    try {
      return await execLocked({ session, argv, files, env, timeoutMs, onOutput, signal })
    } finally {
      release()
    }
  }

  /**
   * The body of exec() once the per-session lock is held: write files, run, collect changed files.
   * Takes and returns the same values as exec().
   */
  async function execLocked({ session, argv, files, env, timeoutMs, onOutput, signal }) {
    if (!Array.isArray(argv) || !argv.length || argv.some((a) => typeof a !== 'string')) {
      throw new Error('argv must be a non-empty array of strings')
    }
    const dir = wsDir(session)
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 })
    const used = (await snapshot(dir)).total
    if (used > cfg.maxDirBytes) {
      throw new Error(
        `This session's workspace is ${(used / 1048576).toFixed(0)} MB (limit ${cfg.maxDirBytes / 1048576} MB). Delete files in ${dir} to continue.`,
      )
    }
    for (const [name, content] of Object.entries(files)) {
      if (!/^[\w.-]+$/.test(name)) {
        throw new Error(`invalid file name "${name}"`)
      }
      await fsp.writeFile(path.join(dir, name), content)
    }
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

    const before = await snapshot(dir)
    const limit = Math.min(timeoutMs || cfg.timeoutMs, cfg.maxTimeoutMs)
    const started = Date.now()
    busy.add(session)
    try {
        debugger;
      return await runExec()
    } finally {
      busy.delete(session)
    }
    /** Start the container if needed, spawn `podman exec`, stream output and diff the workspace. */
    async function runExec() {
      const c = await ensure(session)
      lastUsed.set(session, Date.now())
      const args = [
        'exec',
        '--workdir=/work',
        ...Object.entries(env).map(([k, v]) => `--env=${k}=${v}`),
        cname(session),
        ...argv,
      ]
      const child = spawn(cfg.podman, args, { stdio: ['ignore', 'pipe', 'pipe'] })
      let killed = false
      /** Stop the container (individual exec'd processes cannot be targeted) and the exec client. */
      const kill = () => {
        if (killed) {
          return
        }
        killed = true
        killContainer(session).catch(() => {}) // processes cannot be reliably targeted individually: stop the container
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
      lastUsed.set(session, Date.now())

      const after = await snapshot(dir)
      const changed = []
      for (const [rel, f] of after.files) {
        const b = before.files.get(rel)
        if (!b || b.sig !== f.sig) {
          changed.push({ path: rel, size: f.size, mime: mimeFor(rel) })
        }
      }
      return {
        ...res,
        durationMs: Date.now() - started,
        files: changed.slice(0, 50),
        containerStarted: c.started,
      }
    }
  }

  /**
   * Resolve a workspace file for serving (rejects traversal and symlink escapes).
   *
   * @param {string} session
   * @param {string} rel  path relative to /work
   * @returns {Promise<{abs: string, size: number, mime: string}>}
   * @throws {Error} with `.status` 400, 403 or 404
   */
  async function readFile(session, rel) {
    /** Build an error carrying an HTTP status. */
    const bad = (status, m) => Object.assign(new Error(m), { status })
    rel = String(rel || '')
    if (!rel || rel.includes('\0') || path.isAbsolute(rel) || rel.split('/').includes('..')) {
      throw bad(400, 'Bad path')
    }
    let dir, full
    try {
      dir = await fsp.realpath(wsDir(session))
    } catch {
      throw bad(404, 'Not found')
    }
    try {
      full = await fsp.realpath(path.join(dir, rel))
    } catch {
      throw bad(404, 'Not found')
    }
    if (!within(dir, full)) {
      throw bad(403, 'Forbidden')
    } // symlink escape
    const st = await fsp.lstat(full)
    if (!st.isFile()) {
      throw bad(404, 'Not found')
    }
    return { abs: full, size: st.size, mime: mimeFor(full) }
  }

  /**
   * Write files into the session's workspace (plain file names only).
   *
   * @param {string} session
   * @param {Object<string, string>} files  name -> content
   */
  async function writeFiles(session, files) {
    const dir = wsDir(session)
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 })
    for (const [name, content] of Object.entries(files)) {
      if (!/^[\w.-]+$/.test(name)) {
        throw new Error(`invalid file name "${name}"`)
      }
      await fsp.writeFile(path.join(dir, name), content)
    }
  }
  /**
   * Copy a workspace (used when a session is forked). Skipped when it exceeds the size limit.
   *
   * @param {string} from  parent session
   * @param {string} to  child session
   */
  async function cloneWorkspace(from, to) {
    const src = wsDir(from)
    try {
      await fsp.access(src)
    } catch {
      return
    }
    if ((await snapshot(src)).total > cfg.maxDirBytes) {
      return
    }
    await fsp.cp(src, wsDir(to), {
      recursive: true,
      verbatimSymlinks: true,
      filter: (f) => !f.includes(`${path.sep}.home${path.sep}.npm`),
    })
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
    await fsp.rm(wsDir(session), { recursive: true, force: true })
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

  return {
    cfg,
    health,
    exec,
    readFile,
    writeFiles,
    reset,
    destroy,
    cloneWorkspace,
    workspacePath: wsDir,
    cleanupStale,
    stop,
    snapshot,
  }
}
