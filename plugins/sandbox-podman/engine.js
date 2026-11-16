import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { num, within } from '../../kernel/util.js'

export const MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.html': 'text/html', '.txt': 'text/plain', '.md': 'text/plain', '.csv': 'text/csv',
  '.json': 'application/json', '.log': 'text/plain', '.py': 'text/plain', '.js': 'text/plain', '.ts': 'text/plain',
  '.tsx': 'text/plain', '.jsx': 'text/plain', '.pdf': 'application/pdf',
}
export const mimeFor = (name) => MIME[path.extname(name).toLowerCase()] || 'application/octet-stream'
const SKIP_DIRS = new Set(['node_modules', '__pycache__', '.cache', '.npm', '.home', '.git'])
const SESSION_RE = /^[A-Za-z0-9_-]{1,64}$/

export function configFrom(env, over = {}) {
  return {
    podman: env.SANDBOX_PODMAN || 'podman',
    image: env.SANDBOX_IMAGE || 'localhost/chat-sandbox:latest',
    baseDir: path.resolve(env.SANDBOX_DIR || 'sandbox-data'),
    memory: env.SANDBOX_MEMORY || '2g',
    cpus: env.SANDBOX_CPUS || '2',
    pids: num(env.SANDBOX_PIDS, 512),
    network: env.SANDBOX_NETWORK || 'auto', // auto | none | egress   (never "open")
    userns: env.SANDBOX_USERNS ?? 'keep-id', // '' disables
    init: env.SANDBOX_INIT || 'tini', // tini (in the image) | podman (podman --init; image needs no tini) | none
    timeoutMs: num(env.SANDBOX_TIMEOUT_MS, 60_000),
    maxTimeoutMs: num(env.SANDBOX_MAX_TIMEOUT_MS, 600_000),
    maxOutput: num(env.SANDBOX_MAX_OUTPUT, 64 * 1024), // per stream
    maxDirBytes: num(env.SANDBOX_MAX_DIR_MB, 500) * 1024 * 1024,
    idleMs: num(env.SANDBOX_IDLE_MIN, 30) * 60_000, // idle containers are stopped (workspace is kept)
    ...over,
  }
}

// One long-lived container per session (`podman run -d … sleep infinity`), commands via `podman exec`.
// Files persist (workspace dir mounted at /work, HOME lives there too, so `pip install --user` etc. persist);
// processes die with the container: on timeout, Stop, or when idle. It is restarted on the next call.
export function createEngine(cfg, { egress } = {}) {
  const podmanOnce = (args, timeout = 15_000) =>
    new Promise((resolve) => {
      let out = ''
      const c = spawn(cfg.podman, args, { stdio: ['ignore', 'pipe', 'pipe'] })
      const t = setTimeout(() => c.kill('SIGKILL'), timeout)
      c.stdout.on('data', (d) => (out += d))
      c.stderr.on('data', (d) => (out += d))
      c.on('error', (err) => { clearTimeout(t); resolve({ code: -1, out: err.code === 'ENOENT' ? `'${cfg.podman}' was not found on PATH` : err.message }) })
      c.on('close', (code) => { clearTimeout(t); resolve({ code, out }) })
    })

  const wsDir = (session) => {
    if (!SESSION_RE.test(String(session))) throw new Error('invalid session id')
    return path.join(cfg.baseDir, String(session))
  }
  const cname = (session) => `chatsbx-${session}`
  const lastUsed = new Map()
  const starting = new Map()
  const exclusive = new Map() // per-session exec lock
  const busy = new Set()

  async function health() {
    const v = await podmanOnce(['--version'])
    if (v.code !== 0) return { ok: false, backend: 'podman', problems: [`Podman unavailable: ${v.out.trim()}`] }
    const problems = []
    const r = await podmanOnce(['image', 'exists', cfg.image])
    if (r.code !== 0) problems.push(`Sandbox image ${cfg.image} is missing. Build it with: npm run sandbox:build`)
    const warnings = []
    if (cfg.network !== 'none' && egress) {
      const h = await egress.health().catch((e) => ({ ok: false, problems: [e.message] }))
      if (!h.ok) (cfg.network === 'egress' ? problems : warnings).push(`Egress proxy unavailable: ${h.problems.join(' ')}${cfg.network === 'auto' ? ' — the sandbox runs with NO network.' : ''}`)
    } else if (cfg.network === 'egress' && !egress) problems.push('SANDBOX_NETWORK=egress but the sandbox-egress plugin is not enabled')
    return { ok: problems.length === 0, backend: 'podman', version: v.out.trim(), problems, warnings }
  }

  async function snapshot(dir) {
    const files = new Map()
    let total = 0
    async function walk(d, depth) {
      let ents
      try { ents = await fsp.readdir(d, { withFileTypes: true }) } catch { return }
      for (const ent of ents) {
        const full = path.join(d, ent.name)
        if (ent.isSymbolicLink()) continue
        if (ent.isDirectory()) { if (depth < 4 && !SKIP_DIRS.has(ent.name)) await walk(full, depth + 1) }
        else if (ent.isFile() && files.size < 2000) {
          const st = await fsp.lstat(full)
          total += st.size
          files.set(path.relative(dir, full).split(path.sep).join('/'), { size: st.size, sig: `${st.size}:${st.mtimeMs}` })
        }
      }
    }
    await walk(dir, 0)
    return { files, total }
  }

  async function networkFor(session) {
    if (cfg.network === 'none' || !egress) return { net: 'none', env: [] }
    try {
      const n = await egress.network(session)
      return { net: n.network, env: Object.entries(n.env).map(([k, v]) => `--env=${k}=${v}`) }
    } catch (e) {
      if (cfg.network === 'egress') throw new Error(`Egress proxy unavailable: ${e.message}`)
      return { net: 'none', env: [], warning: e.message }
    }
  }

  async function ensure(session) {
    const name = cname(session)
    const inflight = starting.get(session)
    if (inflight) return inflight
    const p = (async () => {
      const dir = wsDir(session)
      await fsp.mkdir(path.join(dir, '.home'), { recursive: true, mode: 0o700 })
      const e = await podmanOnce(['container', 'exists', name])
      if (e.code === 0) return { started: false }
      const { net, env: netEnv } = await networkFor(session)
      const args = [
        'run', '-d', '--rm', `--name=${name}`, '--pull=never', `--network=${net}`,
        '--read-only', '--tmpfs=/tmp:rw,size=256m',
        '--cap-drop=ALL', '--security-opt=no-new-privileges',
        `--pids-limit=${cfg.pids}`, `--memory=${cfg.memory}`, `--memory-swap=${cfg.memory}`, `--cpus=${cfg.cpus}`,
        '--ulimit=fsize=1073741824', '--ulimit=nofile=1024',
        ...(cfg.userns ? [`--userns=${cfg.userns}`] : []),
        ...(cfg.init === 'podman' ? ['--init'] : []),
        `--volume=${dir}:/work:rw,Z`, '--workdir=/work',
        '--env=HOME=/work/.home', '--env=PIP_USER=1', '--env=PIP_BREAK_SYSTEM_PACKAGES=1', '--env=PYTHONUSERBASE=/work/.home/.local',
        '--env=NPM_CONFIG_PREFIX=/work/.home/.npm-global', '--env=NPM_CONFIG_CACHE=/work/.home/.npm', '--env=PYTHONDONTWRITEBYTECODE=1', '--env=MPLBACKEND=Agg',
        '--env=PATH=/work/.home/.local/bin:/work/.home/.npm-global/bin:/node_modules/.bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        ...netEnv,
        cfg.image, ...(cfg.init === 'tini' ? ['tini', '--'] : []), 'sleep', 'infinity',
      ]
      const r = await podmanOnce(args, 60_000)
      if (r.code !== 0) throw new Error(`Could not start the sandbox container: ${r.out.trim().split('\n').pop()}`)
      return { started: true }
    })().finally(() => starting.delete(session))
    starting.set(session, p)
    return p
  }

  const killContainer = async (session) => {
    const name = cname(session)
    await podmanOnce(['kill', '--signal=KILL', name], 10_000)
    await podmanOnce(['rm', '-f', name], 10_000)
  }

  async function exec({ session, argv, files = {}, env = {}, timeoutMs, onOutput = () => {}, signal }) {
    const prev = exclusive.get(session) || Promise.resolve()
    let release
    exclusive.set(session, new Promise((r) => (release = r)))
    await prev
    try { return await execLocked({ session, argv, files, env, timeoutMs, onOutput, signal }) } finally { release() }
  }

  async function execLocked({ session, argv, files, env, timeoutMs, onOutput, signal }) {
    if (!Array.isArray(argv) || !argv.length || argv.some((a) => typeof a !== 'string')) throw new Error('argv must be a non-empty array of strings')
    const dir = wsDir(session)
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 })
    const used = (await snapshot(dir)).total
    if (used > cfg.maxDirBytes) throw new Error(`This session's workspace is ${(used / 1048576).toFixed(0)} MB (limit ${cfg.maxDirBytes / 1048576} MB). Delete files in ${dir} to continue.`)
    for (const [name, content] of Object.entries(files)) {
      if (!/^[\w.-]+$/.test(name)) throw new Error(`invalid file name "${name}"`)
      await fsp.writeFile(path.join(dir, name), content)
    }
    const res = { stdout: '', stderr: '', truncated: false, timedOut: false, aborted: false, exitCode: null }
    if (signal?.aborted) return { ...res, aborted: true, durationMs: 0, files: [] }

    const before = await snapshot(dir)
    const limit = Math.min(timeoutMs || cfg.timeoutMs, cfg.maxTimeoutMs)
    const started = Date.now()
    busy.add(session)
    try { return await runExec() } finally { busy.delete(session) }
    async function runExec() {
    const c = await ensure(session)
    lastUsed.set(session, Date.now())

    const args = ['exec', '--workdir=/work', ...Object.entries(env).map(([k, v]) => `--env=${k}=${v}`), cname(session), ...argv]
    const child = spawn(cfg.podman, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let killed = false
    const kill = () => {
      if (killed) return
      killed = true
      killContainer(session).catch(() => {}) // processes cannot be reliably targeted individually: stop the container
      setTimeout(() => child.kill('SIGKILL'), 3000).unref()
    }
    const timer = setTimeout(() => { res.timedOut = true; kill() }, limit)
    const onAbort = () => { res.aborted = true; kill() }
    signal?.addEventListener('abort', onAbort, { once: true })

    const pump = (stream, key) => {
      const dec = new StringDecoder('utf8')
      stream.on('data', (buf) => {
        const text = dec.write(buf)
        if (!text) return
        const room = cfg.maxOutput - res[key].length
        if (room > 0) {
          const kept = text.slice(0, room)
          res[key] += kept
          onOutput({ stream: key, text: kept })
          if (kept.length < text.length) res.truncated = true
        } else res.truncated = true
      })
    }
    pump(child.stdout, 'stdout')
    pump(child.stderr, 'stderr')

    await new Promise((resolve) => {
      let spawnFailed = false
      child.on('error', (err) => {
        spawnFailed = true
        res.stderr += err.code === 'ENOENT' ? `'${cfg.podman}' was not found on PATH\n` : `${err.message}\n`
        res.exitCode = -1
        resolve()
      })
      child.on('close', (code) => { if (!spawnFailed) res.exitCode = code; resolve() })
    })
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
    lastUsed.set(session, Date.now())

    const after = await snapshot(dir)
    const changed = []
    for (const [rel, f] of after.files) {
      const b = before.files.get(rel)
      if (!b || b.sig !== f.sig) changed.push({ path: rel, size: f.size, mime: mimeFor(rel) })
    }
    return { ...res, durationMs: Date.now() - started, files: changed.slice(0, 50), containerStarted: c.started }
    }
  }

  async function readFile(session, rel) { // for serving: returns {abs, size, mime} or throws {status}
    const bad = (status, m) => Object.assign(new Error(m), { status })
    rel = String(rel || '')
    if (!rel || rel.includes('\0') || path.isAbsolute(rel) || rel.split('/').includes('..')) throw bad(400, 'Bad path')
    let dir, full
    try { dir = await fsp.realpath(wsDir(session)) } catch { throw bad(404, 'Not found') }
    try { full = await fsp.realpath(path.join(dir, rel)) } catch { throw bad(404, 'Not found') }
    if (!within(dir, full)) throw bad(403, 'Forbidden') // symlink escape
    const st = await fsp.lstat(full)
    if (!st.isFile()) throw bad(404, 'Not found')
    return { abs: full, size: st.size, mime: mimeFor(full) }
  }

  async function writeFiles(session, files) {
    const dir = wsDir(session)
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 })
    for (const [name, content] of Object.entries(files)) {
      if (!/^[\w.-]+$/.test(name)) throw new Error(`invalid file name "${name}"`)
      await fsp.writeFile(path.join(dir, name), content)
    }
  }
  async function cloneWorkspace(from, to) {
    const src = wsDir(from)
    try { await fsp.access(src) } catch { return }
    if ((await snapshot(src)).total > cfg.maxDirBytes) return
    await fsp.cp(src, wsDir(to), { recursive: true, verbatimSymlinks: true, filter: (f) => !f.includes(`${path.sep}.home${path.sep}.npm`) })
  }
  const reset = (session) => killContainer(session)
  async function destroy(session) {
    await killContainer(session)
    await fsp.rm(wsDir(session), { recursive: true, force: true })
  }

  // housekeeping: remove containers left over from a previous process; stop idle ones
  async function cleanupStale() {
    const r = await podmanOnce(['ps', '-a', '--filter', 'name=chatsbx-', '--format', '{{.Names}}'])
    if (r.code !== 0) return
    for (const n of r.out.split('\n').map((s) => s.trim()).filter(Boolean)) await podmanOnce(['rm', '-f', n])
  }
  const reaper = setInterval(() => {
    for (const [s, t] of lastUsed) if (Date.now() - t > cfg.idleMs && !busy.has(s)) { lastUsed.delete(s); killContainer(s).catch(() => {}) }
  }, 60_000)
  reaper.unref()
  const stop = async () => { clearInterval(reaper); for (const s of lastUsed.keys()) await killContainer(s).catch(() => {}) }

  return { cfg, health, exec, readFile, writeFiles, reset, destroy, cloneWorkspace, workspacePath: wsDir, cleanupStale, stop, snapshot }
}
