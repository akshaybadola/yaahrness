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
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import type { Readable } from 'node:stream'
import { num } from '../../kernel/util.ts'
import type {
  EgressProxy,
  EgressService,
  ExecOptions,
  ExecResult,
  FileInfo,
  Health,
  PtyOptions,
  SandboxCapabilities,
  SandboxProc,
  SandboxService,
  SandboxTerm,
  SpawnOptions,
  SlotsService,
} from '../../sdk/services.ts'
import { applyFirewall, proxyAddrFromHosts } from './firewall.ts'

/** File extension -> MIME type for files the sandbox wrote. */
export const MIME: Record<string, string> = {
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
 */
export const mimeFor = (name: string) =>
  MIME[path.extname(name).toLowerCase()] || 'application/octet-stream'
/** Directories ignored when listing changed files. */
const SKIP_DIRS = ['node_modules', '__pycache__', '.cache', '.npm', '.git', '.local', '.home']
/** Valid session ids (they become container and volume names). */
const SESSION_RE = /^[A-Za-z0-9_-]{1,64}$/
/** Container label holding the pid of the kernel that created it. */
/** Total time `stop` may take: under the gateway's kernel stop grace (10 s). */
const STOP_DEADLINE_MS = 7000
const OWNER_LABEL = 'chatsbx.owner'
/** The multi-user gateway's name for this kernel's user, on every container (docs/MANAGED_MODE.md). */
const USER_LABEL = 'chatsbx.user'
/** A user name safe for a podman label value. */
const USER_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/

/** Thrown when no sandbox slot is free (status 409; the message names who holds them). */
export class SandboxBusyError extends Error {
  readonly status = 409
  readonly code = 'SANDBOX_BUSY'
  readonly refusal: SlotRefusal
  /** The refusal from the slots service, turned into a message for the tool result. */
  constructor(refusal: SlotRefusal) {
    super(busyMessage(refusal))
    this.refusal = refusal
  }
}

/** What `slots.acquire` answers when no slot is free. */
export type SlotRefusal = Extract<Awaited<ReturnType<SlotsService['acquire']>>, { ok: false }>

/**
 * The tool result text for a refused sandbox start: who holds the slots (in this user's kernel)
 * or that the machine is full.
 */
export function busyMessage(r: SlotRefusal): string {
  if (r.scope === 'machine') {
    return `Sandbox not started: the machine's ${r.limit} sandboxes are all in use. Try again later.`
  }
  const who = r.busy.map((b) => `chat "${b.label || b.holder}"`).join(', ')
  return (
    `Sandbox not started: sandbox in use by ${who} (${r.limit} at a time). ` +
    'Stop that sandbox (the button in this chat), or wait until it is idle.'
  )
}
/** Script run inside the container to read one file under the workdir (exit 3 = escape, 4 = missing, 5 = too big). */
const READ_SH =
  'w=$(realpath -e -- "$2") || exit 4; p=$(realpath -e -- "$1") || exit 4; ' +
  'case "$p" in "$w"/*) ;; *) exit 3;; esac; [ -f "$p" ] || exit 4; ' +
  '[ "$(wc -c < "$p")" -le "$3" ] || exit 5; cat -- "$p"'
/** Script run inside the container to write stdin to a file (creating parent folders). */
const WRITE_SH = 'mkdir -p -- "$(dirname -- "$1")" && cat > "$1"'

/**
 * Is a process with this pid running? (pid 0/NaN = unlabelled legacy container: treat as dead)
 */
function isAlive(pid: number) {
  if (!pid) {
    return false
  }
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Parse extra `podman run` arguments: a JSON array, or words separated by spaces.
 */
export function parseRunArgs(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map(String)
  }
  const text = String(value || '').trim()
  if (!text) {
    return []
  }
  if (text.startsWith('[')) {
    const list: unknown = JSON.parse(text)
    if (!Array.isArray(list)) {
      throw new Error('SANDBOX_RUN_ARGS: a JSON value must be an array of strings')
    }
    return list.map(String)
  }
  return text.split(/\s+/)
}

/** slirp4netns's address for the host's loopback (with allow_host_loopback=true). */
export const SLIRP_HOST_LOOPBACK = '10.0.2.2'
/** Address pasta maps to the host's loopback (--map-host-loopback); podman's own host.containers.internal. */
export const PASTA_HOST_LOOPBACK = '169.254.1.2'

/**
 * Network and proxy so a container reaches an egress proxy on the host's loopback. Neither
 * network does it by default: pasta (podman >= 5.3) maps host.containers.internal to the host's
 * external address (and keeps the one it saw at start, so a wifi change breaks it), slirp4netns to
 * the LAN address. pasta gets `--map-guest-addr none --map-host-loopback 169.254.1.2` (pasta >=
 * 2024_08_14), slirp4netns `allow_host_loopback=true` (the host's loopback is 10.0.2.2); the proxy
 * variables and the firewall then use that address, and the firewall still allows only it and the
 * proxy port. Left alone: other networks, a proxy that listens elsewhere, an operator-set
 * SANDBOX_EGRESS_PROXY_ADDR, and pasta options that already map the host's loopback.
 *
 * Example:
 *   loopbackNetwork('slirp4netns', {host: 'host.containers.internal', addr: null, port: 3128, env, loopback: true})
 *   // → {net: 'slirp4netns:allow_host_loopback=true', proxy: {addr: '10.0.2.2', env: {HTTP_PROXY: 'http://10.0.2.2:3128', ...}}}
 *   loopbackNetwork('pasta', proxy).net
 *   // → 'pasta:--map-guest-addr,none,--map-host-loopback,169.254.1.2'
 */
export function loopbackNetwork(
  net: string,
  proxy: EgressProxy,
): { net: string; proxy: EgressProxy } {
  const [mode, opts = ''] = net.split(/:(.*)/s)
  if (!proxy.loopback || proxy.pinned) {
    return { net, proxy }
  }
  let out: string
  let addr: string
  if (mode === 'slirp4netns') {
    const rest = opts.split(',').filter((o) => o && !o.startsWith('allow_host_loopback='))
    out = `slirp4netns:${['allow_host_loopback=true', ...rest].join(',')}`
    addr = SLIRP_HOST_LOOPBACK
  } else if (mode === 'pasta') {
    if (/--map-host-loopback|(^|,)-U(,|$)|--map-gw/.test(opts)) {
      return { net, proxy }
    }
    const mine = ['--map-guest-addr', 'none', '--map-host-loopback', PASTA_HOST_LOOPBACK]
    out = `pasta:${[...mine, ...opts.split(',').filter(Boolean)].join(',')}`
    addr = PASTA_HOST_LOOPBACK
  } else {
    return { net, proxy }
  }
  // `//[user:pass@]host:port`: the chat's proxy credential (workspaces) stays in the URL
  const from = new RegExp(
    `//((?:[^/@\\s]+@)?)${(proxy.addr || proxy.host).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:${proxy.port}`,
    'g',
  )
  const env = Object.fromEntries(
    Object.entries(proxy.env || {}).map(([k, v]) => [
      k,
      v.replace(from, `//$1${addr}:${proxy.port}`),
    ]),
  )
  return { net: out, proxy: { ...proxy, host: addr, addr, env } }
}

/** node-pty is an optional dependency (npm run pty:install): a non-literal specifier keeps the type check
 * independent of whether it is installed; PtyLib below is the surface the engine uses. */
const PTY_MODULE = 'node-pty'
/** Load node-pty. */
const defaultLoadPty = (): Promise<unknown> => import(PTY_MODULE)

/** An integer within [lo, hi], else `dflt`. */
const clampInt = (v: unknown, lo: number, hi: number, dflt: number): number =>
  Number.isInteger(v) ? Math.max(lo, Math.min(hi, v as number)) : dflt

/**
 * Started in the container before the user's shell: record the pid (the session leader of the
 * exec's tty) so kill() can end the session, then become the shell.
 */
export const PTY_START_SH = 'echo $$ > "$1" 2>/dev/null; shift; exec "$@"'
/** kill(): SIGHUP to the shell's session, SIGKILL to what is left, then the pid file goes. */
export const PTY_KILL_SH =
  'p=$(cat "$1" 2>/dev/null) || exit 0; [ -n "$p" ] || exit 0; ' +
  '(pkill -HUP -s "$p" || kill -HUP -- "-$p") 2>/dev/null; sleep 0.5; ' +
  '(pkill -KILL -s "$p" || kill -KILL -- "-$p") 2>/dev/null; rm -f "$1"; exit 0'

/**
 * `podman exec` arguments of a terminal.
 */
export function ptyArgs(
  cfg: EngineConfig,
  name: string,
  {
    argv,
    env,
    workdir,
    pidFile,
  }: { argv: string[]; env: Record<string, string>; workdir: string; pidFile: string },
): string[] {
  return [
    'exec',
    '-it',
    '--detach-keys=',
    '-e',
    'TERM=xterm-256color',
    `--workdir=${workdir}`,
    ...Object.entries(env).map(([k, v]) => `--env=${k}=${v}`),
    name,
    'sh',
    '-c',
    PTY_START_SH,
    'sh',
    pidFile,
    ...argv,
  ]
}

/** Engine configuration (`configFrom`): image, limits, workspace, environment, network, timeouts. */
export interface EngineConfig {
  podman: string
  image: string
  /** the agent's working folder inside the container */
  workdir: string
  workspace: 'volume' | 'bind' | 'image'
  /** host folders for workspace=bind */
  baseDir: string
  volumeOpts: string
  envFile: string
  /** config only: extra KEY: value pairs */
  env: Record<string, string>
  runArgs: string[]
  readOnly: boolean
  tmpfs: string
  /** CDI device a workspace's `gpus: "all"` passes (podman --device); '' = no GPU for anyone */
  gpuDevice: string
  memory: string
  cpus: string
  pids: number
  network: 'auto' | 'none' | 'egress'
  egressNetwork: string
  nsenter: string
  nft: string
  userns: string
  user: string
  init: 'tini' | 'podman' | 'none'
  trackFiles: boolean
  timeoutMs: number
  maxTimeoutMs: number
  maxOutput: number
  maxDirBytes: number
  maxReadBytes: number
  idleMs: number
  mountDir: string
  mountLabel: string
  pty: boolean
  /** the multi-user gateway's name for this user: containers get the label chatsbx.user */
  tenant: string
}

/**
 * Build the engine configuration: defaults, then `env` (SANDBOX_* variables: tests and tools),
 * then `over`. The plugin passes no env and its config as `over` (the config file with the shell
 * on top, kernel/options.ts), where sizes are in MB (`maxDirMB`, `maxReadMB`) and `build` belongs
 * to `npm run sandbox:build`.
 */
export function configFrom(
  env: Record<string, string | undefined>,
  over: Record<string, unknown> = {},
): EngineConfig {
  const { maxDirMB, maxReadMB, build: _build, ...rest } = over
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
    gpuDevice: env.SANDBOX_GPU_DEVICE ?? 'nvidia.com/gpu=all', // '' = a workspace cannot ask for a GPU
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
    pty: (env.SANDBOX_PTY ?? '1') !== '0', // terminals through node-pty when it is installed
    tenant: '', // config only (the gateway's generated config): label chatsbx.user=<name>
    ...rest,
  } as EngineConfig
  if (maxDirMB !== undefined) {
    cfg.maxDirBytes = num(maxDirMB, 500) * 1024 * 1024
  }
  if (maxReadMB !== undefined) {
    cfg.maxReadBytes = num(maxReadMB, 20) * 1024 * 1024
  }
  if (cfg.gpuDevice && !/^[A-Za-z0-9._/-]+=[A-Za-z0-9._-]+$/.test(cfg.gpuDevice)) {
    throw new Error(
      `SANDBOX_GPU_DEVICE must be a CDI device like nvidia.com/gpu=all (got "${cfg.gpuDevice}")`,
    )
  }
  cfg.baseDir = path.resolve(cfg.baseDir)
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
 * @throws {Error} with `.status` 400 for absolute paths, "..", NUL or empty paths
 */
export function inWorkdir(workdir: string, rel: unknown): string {
  const r = String(rel ?? '')
  if (!r || r.includes('\0') || r.startsWith('/') || r.split('/').includes('..')) {
    throw Object.assign(new Error('Bad path'), { status: 400 })
  }
  return path.posix.join(workdir, r)
}

/** Minimal node-pty surface the engine uses (optional dependency). */
interface PtyProcess {
  onData(fn: (d: string) => void): void
  onExit(fn: (e: { exitCode: number; signal?: number }) => void): void
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(signal?: string): void
}
interface PtyLib {
  spawn(
    file: string,
    args: string[],
    opts: { name: string; cols: number; rows: number; env: NodeJS.ProcessEnv },
  ): PtyProcess
}

/** A read-only data folder for a session: real host path, mounted at `<mountDir>/<as>`. */
export interface EngineMount {
  host: string
  as: string
}

/**
 * Overrides of the engine config for one session (a workspace's limits). Only these keys exist:
 * everything that decides what runs on the host (runArgs, env files, podman, mounts) stays global.
 */
export interface SessionLimits {
  memory?: string
  cpus?: string
  pids?: number
  timeoutMs?: number
  maxTimeoutMs?: number
  maxDirBytes?: number
  network?: 'auto' | 'none' | 'egress'
  image?: string
  env?: Record<string, string>
  /** /dev/shm size in MB (podman --shm-size) */
  shmMB?: number
  /** size of the /tmp tmpfs in MB */
  tmpMB?: number
  /** largest single file a process may write, MB (ulimit fsize) */
  maxFileMB?: number
  /** open files per process (ulimit nofile) */
  nofile?: number
  /** idle time before the container is stopped, ms */
  idleMs?: number
  /** stdout/stderr bytes kept per command */
  maxOutput?: number
  /** largest file read back out of the sandbox, bytes */
  maxReadBytes?: number
  /** pass the operator's GPU device (`gpuDevice`) */
  gpus?: 'all' | 'none'
}

/** The fields of a session's limits that are arguments of `podman run` (a change restarts the container). */
const RUN_FIELDS = [
  'memory',
  'cpus',
  'pids',
  'network',
  'image',
  'env',
  'shmMB',
  'tmpMB',
  'maxFileMB',
  'nofile',
  'gpus',
] as const

/**
 * Key of the limits that need a new container; the others (timeouts, output, idle...) apply to
 * the running one, so changing them does not stop background jobs.
 *
 * Example: runKey({cpus: '4', timeoutMs: 5}) === runKey({cpus: '4'})   // true
 */
export function runKey(lim: SessionLimits): string {
  const picked: Record<string, unknown> = {}
  for (const f of RUN_FIELDS) {
    if (lim[f] !== undefined) {
      picked[f] = lim[f]
    }
  }
  return Object.keys(picked).length ? JSON.stringify(picked) : ''
}

/**
 * The `--tmpfs` value with a workspace's size: the global setting's mount and options, its size
 * replaced (`/tmp:rw,size=256m` + 2048 → `/tmp:rw,size=2048m`).
 *
 * Example: tmpfsFor('/tmp:rw,size=256m', 2048)   // '/tmp:rw,size=2048m'
 */
export function tmpfsFor(global: string, mb: number | undefined): string {
  if (!mb) {
    return global
  }
  if (!global) {
    return `/tmp:rw,size=${mb}m`
  }
  return /size=[^,]*/.test(global)
    ? global.replace(/size=[^,]*/, `size=${mb}m`)
    : `${global},size=${mb}m`
}

export interface EngineDeps {
  egress?: EgressService | null | undefined
  log?: { debug?(msg: string, f?: object): void; info?(msg: string, f?: object): void } | undefined
  mountsFor?: ((session: string) => Promise<EngineMount[]> | EngineMount[]) | undefined
  /** per-session overrides of the limits (a container restarts when they change) */
  limitsFor?: ((session: string) => SessionLimits | undefined) | undefined
  loadPty?: () => Promise<unknown>
  /** limits on running sandboxes (plugins/slots); none: no limit */
  slots?: SlotsService | null | undefined
  /** the label of a session's slot (its chat title) */
  slotLabel?: ((session: string) => string | undefined) | undefined
  /** a start was refused for want of a slot (sandbox-podman logs it into the chat) */
  onBusy?: ((session: string, refusal: SlotRefusal) => void) | undefined
}

/** What a podman run returned: stdout (text and bytes), stderr. */
interface PodmanResult {
  code: number
  /** stdout + stderr as text */
  out: string
  data: Buffer
  err: string
}

/** The engine: the sandbox contract plus what sandbox-podman's index needs. */
export interface Engine extends SandboxService {
  capabilities(): SandboxCapabilities
  release(session: string): Promise<void>
  restartAll(): Promise<number>
  spawn(session: string, argv: string[], opts?: SpawnOptions): Promise<SandboxProc>
  pty(session: string, o?: PtyOptions): Promise<SandboxTerm>
  hostDir(session: string): string
  ptyReady: Promise<unknown>
  cleanupStale(): Promise<void>
  stop(): Promise<void>
  volumeName(session: string): string
  busy(): string[]
}

/** A terminal as the engine keeps it (kill waits for the session to end). */
interface EngineTerm extends SandboxTerm {
  id: string
  kill(): Promise<void>
}

/** Environment variable names accepted for exec, spawn and terminals. */
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * `--env=K=V` arguments, refusing names podman would read otherwise (an empty name, `=`, or a
 * trailing `*`, which without a value copies matching variables of the HOST environment).
 */
function envArgs(env: Record<string, unknown> | undefined): string[] {
  return Object.entries(env || {}).map(([k, v]) => {
    if (!ENV_NAME_RE.test(k)) {
      throw Object.assign(new Error(`invalid env name ${JSON.stringify(k)}`), { status: 400 })
    }
    return `--env=${k}=${String(v)}`
  })
}

/**
 * Create the engine (the "sandbox" service).
 */
export function createEngine(
  cfg: EngineConfig,
  {
    egress,
    log,
    mountsFor,
    limitsFor,
    loadPty = defaultLoadPty,
    slots,
    slotLabel,
    onBusy,
  }: EngineDeps = {},
): Engine {
  const debug = log?.debug || (() => {})
  // node-pty is an optional dependency (npm run pty:install, never vendored): without it the
  // backend reports console "exec" and consoles fall back to commands
  let ptyLib: PtyLib | null = null
  const ptyReady = (cfg.pty ? Promise.resolve().then(loadPty) : Promise.resolve(null))
    .then((m) => {
      const mod = m as { spawn?: unknown; default?: { spawn?: unknown } } | null
      ptyLib = (mod?.spawn ? mod : mod?.default?.spawn ? mod.default : null) as PtyLib | null
      return ptyLib
    })
    .catch((e: Error) => {
      debug('node-pty not available; terminals fall back to exec', { error: e.message })
      return null
    })
  /**
   * Read-only data folders of a session, checked: `[{host, as}]` (host = absolute real path).
   */
  const mountsOf = async (session: string): Promise<EngineMount[]> => {
    const list = mountsFor ? await mountsFor(session) : []
    for (const m of list) {
      if (
        !path.isAbsolute(m.host) ||
        !/^[A-Za-z0-9._-]{1,64}$/.test(m.as) ||
        /^\.+$/.test(m.as) || // "." / ".." would cover the mount folder or its parent
        /[:,]/.test(m.host)
      ) {
        throw new Error(`invalid data folder ${JSON.stringify(m)}`)
      }
    }
    return list
  }
  /** Overrides of this session (a copy: later changes do not reach a running start). */
  const limitsOf = (session: string): SessionLimits => ({ ...(limitsFor?.(session) ?? {}) })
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
   */
  const podman = (
    args: string[],
    {
      timeout = 15_000,
      input,
      maxBytes = 64 * 1024 * 1024,
      env,
    }: {
      timeout?: number
      input?: string | Buffer | undefined
      maxBytes?: number
      /** extra variables for the podman process only (never put in its argv) */
      env?: Record<string, string>
    } = {},
  ): Promise<PodmanResult> =>
    new Promise((resolve0) => {
      const t0 = Date.now()
      debug('podman', { args: args.map((a) => a.replace(/^(--env=[^=]+=).*/s, '$1***')).join(' ') })
      let settled = false
      /** Resolve and log the outcome (once). */
      const resolve = (r: PodmanResult) => {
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
      const chunks: Buffer[] = []
      let size = 0
      let err = ''
      const c = spawn(cfg.podman, args, {
        stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        ...(env ? { env: { ...process.env, ...env } } : {}),
      })
      const t = setTimeout(() => c.kill('SIGKILL'), timeout)
      c.stdout!.on('data', (d: Buffer) => {
        size += d.length
        if (size <= maxBytes) {
          chunks.push(d)
        }
      })
      c.stderr!.on('data', (d: Buffer) => (err += d))
      c.on('error', (e) => {
        clearTimeout(t)
        const msg =
          (e as NodeJS.ErrnoException).code === 'ENOENT'
            ? `'${cfg.podman}' was not found on PATH`
            : e.message
        resolve({ code: -1, out: msg, data: Buffer.alloc(0), err: msg })
      })
      c.on('close', (code) => {
        clearTimeout(t)
        const data = Buffer.concat(chunks)
        resolve({ code: code ?? -1, out: data.toString('utf8') + err, data, err })
      })
      if (input !== undefined) {
        c.stdin!.on('error', () => {}) // ignore: the result carries podman's exit code and stderr
        c.stdin!.end(input)
      }
    })
  /** Backwards-compatible short form: podmanOnce(args, timeout). */
  const podmanOnce = (args: string[], timeout?: number, env?: Record<string, string>) =>
    podman(args, { ...(timeout === undefined ? {} : { timeout }), ...(env ? { env } : {}) })

  /**
   * Validate a session id.
   *
   * @throws {Error} for an invalid id
   */
  const sid = (session: string) => {
    if (!SESSION_RE.test(String(session))) {
      throw new Error('invalid session id')
    }
    return String(session)
  }
  /** Container name of a session. */
  const cname = (session: string) => `chatsbx-${sid(session)}`
  /** Named volume of a session (workspace=volume). */
  const vname = (session: string) => `chatsbx-ws-${sid(session)}`
  /** Host folder of a session (workspace=bind). */
  const hostDir = (session: string) => path.join(cfg.baseDir, sid(session))
  const lastUsed = new Map<string, number>()
  const mountKeys = new Map<string, string>() // session -> mounts its running container was started with
  const starting = new Map<string, Promise<{ started: boolean }>>()
  const exclusive = new Map<string, Promise<unknown>>() // per-session lock (exec, file I/O)
  const busy = new Set<string>()
  const ptys = new Map<string, Set<EngineTerm>>() // session -> open terminals (an open terminal is not idle)
  const leases = new Map<string, string>() // session -> its slot (while its container runs)

  /**
   * Take a sandbox slot for the session before its container starts (no slots service: no
   * limit). The same session gets its own slot back.
   *
   * @throws {SandboxBusyError} when none is free
   */
  async function takeSlot(session: string) {
    if (!slots) {
      return
    }
    let label: string | undefined
    try {
      label = slotLabel?.(session)
    } catch {
      label = undefined // ignore: the label is only for the busy message
    }
    const got = await slots.acquire('sandbox', session, { label: label || session })
    if (got.ok) {
      leases.set(session, got.lease)
      return
    }
    // holders in this kernel are chats: name them by their title now (renamed since they started)
    const r: SlotRefusal =
      got.scope === 'user'
        ? {
            ...got,
            busy: got.busy.map((b) => ({ ...b, label: titleNow(b.holder) || b.label || b.holder })),
          }
        : got
    try {
      onBusy?.(session, r)
    } catch (e) {
      log?.info?.(`sandbox busy notice failed: ${(e as Error).message}`)
    }
    throw new SandboxBusyError(r)
  }

  /** A session's title now, from the plugin (undefined when unknown). */
  function titleNow(session: string): string | undefined {
    try {
      return slotLabel?.(session)
    } catch {
      return undefined // ignore: the stored label is used
    }
  }

  /** Give the session's slot back (its container stopped, or never started). */
  async function giveSlot(session: string) {
    const lease = leases.get(session)
    if (!lease || !slots) {
      return
    }
    leases.delete(session)
    try {
      await slots.release(lease)
    } catch (e) {
      log?.info?.(`releasing the sandbox slot of ${session} failed: ${(e as Error).message}`)
    }
  }

  /**
   * Run `fn` holding the session's lock (exec and file operations do not interleave).
   */
  async function locked<T>(session: string, fn: () => Promise<T>): Promise<T> {
    const prev = exclusive.get(session) || Promise.resolve()
    let release = () => {}
    const mine = new Promise<void>((r) => (release = r))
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
  function capabilities(): SandboxCapabilities {
    return {
      backend: 'podman',
      workdir: cfg.workdir,
      network: cfg.network === 'none' || !egress ? 'none' : 'egress',
      persistentFiles: cfg.workspace !== 'image',
      mounts: cfg.mountDir, // read-only data folders (per session, deps.mountsFor)
      console: ptyLib ? 'pty' : 'exec', // sandbox contract: pty() works only with 'pty'
    }
  }

  /**
   * Check podman, the image, the env file and (with egress) the firewall tools.
   */
  async function health(): Promise<Health> {
    const v = await podmanOnce(['--version'])
    if (v.code !== 0) {
      return { ok: false, backend: 'podman', problems: [`Podman unavailable: ${v.out.trim()}`] }
    }
    const problems: string[] = []
    const warnings: string[] = []
    const r = await podmanOnce(['image', 'exists', cfg.image])
    if (r.code !== 0) {
      problems.push(`Sandbox image ${cfg.image} is missing. Build it with: npm run sandbox:build`)
    }
    if (cfg.envFile && !fs.existsSync(cfg.envFile)) {
      problems.push(`SANDBOX_ENV_FILE ${cfg.envFile} does not exist`)
    }
    if (cfg.network !== 'none' && egress) {
      const missing: string[] = []
      const h: Health = await Promise.resolve()
        .then(() => egress.health())
        .catch((e: Error) => ({ ok: false, problems: [e.message] }))
      missing.push(...(h.ok ? [] : h.problems))
      for (const [cmd, why] of [
        [cfg.nsenter, 'enters the container namespaces'],
        [cfg.nft, 'writes the sandbox firewall'],
      ] as const) {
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
   */
  function runs(cmd: string): Promise<boolean> {
    return new Promise((resolve) => {
      const c = spawn(cmd, ['--version'], { stdio: 'ignore' })
      c.on('error', () => resolve(false))
      c.on('close', (code) => resolve(code === 0))
    })
  }

  /**
   * Network settings for a new container. Without egress (or SANDBOX_NETWORK=none): no network.
   */
  async function networkFor(
    session: string,
    mode: string,
  ): Promise<{
    net: string
    env: string[]
    /** values of `env`, given to the podman process (so they are not in its argv) */
    inherit: Record<string, string>
    proxy: EgressProxy | null
    warning?: string
  }> {
    const none = { net: 'none', env: [] as string[], inherit: {}, proxy: null }
    if (mode === 'none' || !egress) {
      return none
    }
    try {
      const { net, proxy } = loopbackNetwork(cfg.egressNetwork, await egress.proxy(session))
      // `--env=NAME` (no value) makes podman copy NAME from its own environment: the proxy URL
      // carries the chat's credential and /proc/<pid>/cmdline is readable by other local users
      const inherit: Record<string, string> = {}
      for (const [key, value] of Object.entries(proxy.env || {})) {
        if (!ENV_NAME_RE.test(key)) {
          throw new Error(`invalid proxy variable name: ${key}`)
        }
        inherit[key] = String(value)
      }
      return { net, env: Object.keys(inherit).map((k) => `--env=${k}`), inherit, proxy }
    } catch (error) {
      if (mode === 'egress') {
        throw new Error(`Sandbox egress unavailable: ${(error as Error).message}`)
      }
      return { ...none, warning: (error as Error).message }
    }
  }

  /**
   * Confirm the container is still there shortly after `podman run -d`.
   *
   * @throws {Error} with a hint when it exited at once
   */
  async function verifyRunning(name: string) {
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
   * @throws {Error} after killing the container
   */
  async function lockdown(name: string, proxy: EgressProxy) {
    try {
      const inspect = await podmanOnce(['inspect', '--format', '{{.State.Pid}}', name])
      const pid = inspect.out.trim()
      if (inspect.code !== 0 || !/^[1-9]\d*$/.test(pid)) {
        throw new Error(`cannot find the container's pid: ${inspect.out.trim()}`)
      }
      let addr: string | null = proxy.addr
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
      throw new Error(
        `Sandbox network lockdown failed, container removed: ${(error as Error).message}`,
      )
    }
  }

  /**
   * The `--volume` argument for the session's workspace (none for workspace=image).
   */
  async function workspaceArgs(session: string): Promise<string[]> {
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
   */
  async function ensure(session: string): Promise<{ started: boolean }> {
    const name = cname(session)
    const inflight = starting.get(session)
    if (inflight) {
      return inflight
    }
    const p = (async () => {
      const mounts = await mountsOf(session)
      const lim = limitsOf(session)
      // mounts and limits are fixed at `run`: a change restarts the container (files stay)
      const key = JSON.stringify(mounts) + runKey(lim)
      const e = await podmanOnce(['container', 'exists', name])
      if (e.code === 0) {
        if ((mountKeys.get(session) ?? '[]') === key) {
          return { started: false }
        }
        // the session's data folders changed: mounts are fixed at `run`, so restart (files stay)
        log?.info?.(`restarting the sandbox of ${session}: data folders or limits changed`)
        await killContainer(session)
      }
      await takeSlot(session)
      try {
        return await startContainer(session, name, mounts, key, lim)
      } catch (e) {
        await giveSlot(session)
        throw e
      }
    })().finally(() => starting.delete(session))
    starting.set(session, p)
    return p
  }

  /**
   * `podman run` the session's container (a slot is held), then check it and lock its network.
   */
  async function startContainer(
    session: string,
    name: string,
    mounts: EngineMount[],
    key: string,
    lim: SessionLimits,
  ): Promise<{ started: boolean }> {
    const network = await networkFor(session, lim.network ?? cfg.network)
    if (lim.gpus === 'all' && !cfg.gpuDevice) {
      throw new Error('This workspace asks for a GPU, but no GPU device is configured (gpuDevice).')
    }
    const gpuArgs = lim.gpus === 'all' ? [`--device=${cfg.gpuDevice}`] : []
    const user = cfg.tenant && USER_RE.test(cfg.tenant) ? cfg.tenant : ''
    const args = [
      'run',
      '-d',
      '--rm',
      `--name=${name}`,
      '--pull=never',
      `--network=${network.net}`,
      `--label=${OWNER_LABEL}=${process.pid}`, // lets cleanupStale tell our containers from another kernel's
      ...(user ? [`--label=${USER_LABEL}=${user}`] : []), // the operator lists one user's containers
      '--entrypoint=', // ignore the image's ENTRYPOINT (CUDA/ML images wrap or break our command)
      ...(cfg.readOnly ? ['--read-only'] : []),
      ...(cfg.tmpfs || lim.tmpMB ? [`--tmpfs=${tmpfsFor(cfg.tmpfs, lim.tmpMB)}`] : []),
      ...(lim.shmMB ? [`--shm-size=${lim.shmMB}m`] : []),
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      `--pids-limit=${lim.pids ?? cfg.pids}`,
      `--memory=${lim.memory ?? cfg.memory}`,
      `--memory-swap=${lim.memory ?? cfg.memory}`,
      `--cpus=${lim.cpus ?? cfg.cpus}`,
      `--ulimit=fsize=${(lim.maxFileMB ?? 1024) * 1048576}`,
      `--ulimit=nofile=${lim.nofile ?? 1024}`,
      ...gpuArgs,
      ...(cfg.userns ? [`--userns=${cfg.userns}`] : []),
      ...(cfg.user ? [`--user=${cfg.user}`] : []),
      ...(cfg.init === 'podman' ? ['--init'] : []),
      ...(await workspaceArgs(session)),
      ...mounts.map((m) => `--volume=${m.host}:${cfg.mountDir}/${m.as}:ro`),
      ...(mounts.length && cfg.mountLabel === 'disable' ? ['--security-opt=label=disable'] : []),
      `--workdir=${cfg.workdir}`,
      ...(cfg.envFile ? [`--env-file=${cfg.envFile}`] : []),
      ...envArgs({ ...cfg.env, ...lim.env }),
      ...network.env,
      ...cfg.runArgs,
      lim.image ?? cfg.image,
      ...(cfg.init === 'tini' ? ['tini', '--'] : []),
      'sleep',
      'infinity',
    ]
    const r = await podmanOnce(args, 60_000, network.inherit)
    if (r.code !== 0) {
      throw new Error(`Could not start the sandbox container: ${r.out.trim().split('\n').pop()}`)
    }
    await verifyRunning(name)
    if (network.proxy) {
      await lockdown(name, network.proxy)
    }
    mountKeys.set(session, key)
    return { started: true }
  }

  /**
   * Kill and remove the session's container (the workspace stays, except for workspace=image).
   */
  const killContainer = async (session: string) => {
    const name = cname(session)
    mountKeys.delete(session)
    await podmanOnce(['kill', '--signal=KILL', name], 10_000)
    await podmanOnce(['rm', '-f', name], 10_000)
    await giveSlot(session) // every stop comes through here: idle, release, destroy, restart, stop
  }

  /**
   * List files under the workdir (depth 4, at most 2000) via `find` in the container. Needs GNU
   * find (-printf); returns an empty listing if the image's find cannot do it.
   */
  async function snapshot(
    session: string,
    dir = '.',
  ): Promise<{ files: Map<string, { size: number; sig: string }>; total: number }> {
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
    const files = new Map<string, { size: number; sig: string }>()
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
   */
  async function listFiles(session: string, dir = '.'): Promise<FileInfo[]> {
    return locked(session, async () => {
      await ensure(session)
      const { files } = await snapshot(session, dir)
      return [...files].map(([rel, f]) => ({ path: rel, size: f.size, mime: mimeFor(rel) }))
    })
  }

  /**
   * Write a file into the workspace (parent folders are created). Runs inside the container, as
   * the container's user.
   */
  async function writeFile(session: string, rel: string, data: string | Buffer): Promise<void> {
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
   * @throws {Error} with `.status` 400, 403, 404 or 413
   */
  async function readFile(
    session: string,
    rel: string,
  ): Promise<{ data: Buffer; size: number; mime: string }> {
    const full = inWorkdir(cfg.workdir, rel)
    const maxRead = limitsOf(session).maxReadBytes ?? cfg.maxReadBytes
    return locked(session, async () => {
      await ensure(session)
      const r = await podman(
        ['exec', cname(session), 'sh', '-c', READ_SH, 'sh', full, cfg.workdir, String(maxRead)],
        { timeout: 60_000, maxBytes: maxRead },
      )
      const status = ({ 3: 403, 4: 404, 5: 413 } as Record<number, number>)[r.code]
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
  }: ExecOptions): Promise<ExecResult> {
    if (!Array.isArray(argv) || !argv.length || argv.some((a) => typeof a !== 'string')) {
      throw new Error('argv must be a non-empty array of strings')
    }
    const workdir = cwd ? inWorkdir(cfg.workdir, cwd) : cfg.workdir
    const envList = envArgs(env) // checked before taking the lock
    return locked(session, () =>
      execLocked({ session, argv, stdin, envList, workdir, timeoutMs, onOutput, signal }),
    )
  }

  /**
   * The body of exec() once the session lock is held: run, stream, list changed files.
   * Takes and returns the same values as exec() (with `workdir` resolved).
   */
  async function execLocked({
    session,
    argv,
    stdin,
    envList,
    workdir,
    timeoutMs,
    onOutput,
    signal,
  }: {
    session: string
    argv: string[]
    stdin: string | Buffer | undefined
    envList: string[]
    workdir: string
    timeoutMs: number | undefined
    onOutput: (chunk: { stream: string; text: string }) => void
    signal: AbortSignal | undefined
  }): Promise<ExecResult> {
    const res = {
      stdout: '',
      stderr: '',
      truncated: false,
      timedOut: false,
      aborted: false,
      exitCode: null as number | null,
    }
    if (signal?.aborted) {
      return { ...res, aborted: true, durationMs: 0, files: [] }
    }
    const c = await ensure(session)
    lastUsed.set(session, Date.now())
    const before = cfg.trackFiles ? await snapshot(session) : null
    const lim = limitsOf(session)
    const maxDir = lim.maxDirBytes ?? cfg.maxDirBytes
    if (before && before.total > maxDir) {
      throw new Error(
        `This session's workspace is ${(before.total / 1048576).toFixed(0)} MB (limit ${maxDir / 1048576} MB). Delete files in ${cfg.workdir} to continue.`,
      )
    }
    const limit = Math.min(
      timeoutMs || lim.timeoutMs || cfg.timeoutMs,
      lim.maxTimeoutMs ?? cfg.maxTimeoutMs,
    )
    const started = Date.now()
    busy.add(session)
    try {
      await runProcess()
    } finally {
      busy.delete(session)
    }
    lastUsed.set(session, Date.now())
    const changed: FileInfo[] = []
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
        ...envList,
        cname(session),
        ...argv,
      ]
      debug('podman exec', {
        session,
        argv: argv.join(' '),
        env: envList.map((e) => e.slice(6, e.indexOf('=', 6))).join(',') || '-',
      })
      const child = spawn(cfg.podman, args, {
        stdio: [stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      })
      if (stdin !== undefined) {
        child.stdin!.on('error', () => {}) // ignore: a command that does not read stdin
        child.stdin!.end(stdin)
      }
      let killing: Promise<void> | null = null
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
      const pump = (stream: Readable, key: 'stdout' | 'stderr') => {
        const dec = new StringDecoder('utf8')
        stream.on('data', (buf: Buffer) => {
          const text = dec.write(buf)
          if (!text) {
            return
          }
          const room = (lim.maxOutput ?? cfg.maxOutput) - res[key].length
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
      pump(child.stdout!, 'stdout')
      pump(child.stderr!, 'stderr')

      await new Promise<void>((resolve) => {
        let spawnFailed = false
        child.on('error', (err) => {
          spawnFailed = true
          res.stderr +=
            (err as NodeJS.ErrnoException).code === 'ENOENT'
              ? `'${cfg.podman}' was not found on PATH\n`
              : `${err.message}\n`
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
   */
  async function fork(from: string, to: string): Promise<void> {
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
        limitsOf(from).image ?? cfg.image,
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
  const reset = (session: string): Promise<void> => killContainer(session)
  /**
   * Kill the container and delete the workspace.
   */
  async function destroy(session: string) {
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
      if (
        Date.now() - t > (limitsOf(s).idleMs ?? cfg.idleMs) &&
        !busy.has(s) &&
        !ptys.get(s)?.size
      ) {
        lastUsed.delete(s)
        killContainer(s).catch(() => {})
      }
    }
  }, 60_000)
  reaper.unref()
  /**
   * Stop the reaper and remove every container this engine used, all in one `podman rm -f -t 0`
   * under a total deadline (the gateway kills a kernel `STOP_GRACE_MS` = 10 s after SIGTERM; one
   * container at a time with 10 s each left containers behind once there were a few). Slots are
   * given back after it. Anything still running is removed by the gateway's sweep by label.
   */
  const stop = async () => {
    clearInterval(reaper)
    const deadline = Date.now() + STOP_DEADLINE_MS
    await Promise.allSettled(
      [...ptys.values()].flatMap((set) => [...set].map((t) => t.kill())), // ignore failures: stopping anyway
    )
    const sessions = [...lastUsed.keys()]
    if (!sessions.length) {
      return
    }
    for (const s of sessions) {
      mountKeys.delete(s)
    }
    await podmanOnce(
      ['rm', '-f', '-t', '0', ...sessions.map(cname)],
      Math.max(1000, deadline - Date.now()),
    ).catch(() => {}) // ignore: the sweep by label removes what is left
    await Promise.allSettled(sessions.map((s) => giveSlot(s)))
  }

  /**
   * Kill every running container this engine started, keeping files; each starts again (with the
   * current settings) on its next use.
   */
  async function restartAll(): Promise<number> {
    const ids = [...lastUsed.keys()].filter((s) => !busy.has(s))
    for (const set of ptys.values()) {
      for (const t of set) {
        t.kill().catch(() => {}) // ignore: the container is killed next
      }
    }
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
   */
  async function spawnProcess(
    session: string,
    argv: string[],
    { env = {}, cwd }: SpawnOptions = {},
  ): Promise<SandboxProc> {
    if (!Array.isArray(argv) || !argv.length || argv.some((a) => typeof a !== 'string')) {
      throw new Error('argv must be a non-empty array of strings')
    }
    const workdir = cwd ? inWorkdir(cfg.workdir, cwd) : cfg.workdir
    const envList = envArgs(env)
    await locked(session, () => ensure(session))
    lastUsed.set(session, Date.now())
    const args = ['exec', '-i', `--workdir=${workdir}`, ...envList, cname(session), ...argv]
    debug('podman exec (spawn)', { session, argv: argv.join(' ') })
    const child = spawn(cfg.podman, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    const touch = () => lastUsed.has(session) && lastUsed.set(session, Date.now())
    child.stdout.on('data', touch)
    child.stdin.on('error', () => {}) // ignore: the process is gone; `exited` reports it
    const write = child.stdin.write.bind(child.stdin) as (...a: unknown[]) => boolean
    /** Writes to the process count as use (the idle reaper keeps the container). */
    child.stdin.write = ((...a: unknown[]) => {
      touch()
      return write(...a)
    }) as typeof child.stdin.write
    const exited = new Promise<number | null>((resolve) => {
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
   * Open an interactive terminal in the session's container (sandbox contract `pty`):
   * `podman exec -it -e TERM=xterm-256color --detach-keys= …` under node-pty. Detach keys are off
   * (Ctrl-P is a normal key in shells and editors). The shell records its pid in /tmp so kill()
   * can end its whole session inside the container (pkill -s), not just the podman client: no
   * process is left behind. An open terminal keeps the container from the idle stop; it dies
   * with the container (Restart sandbox, release, a timed-out exec).
   */
  async function pty(
    session: string,
    { argv = ['bash', '-l'], cols = 80, rows = 24, env = {}, cwd }: PtyOptions = {},
  ): Promise<EngineTerm> {
    await ptyReady
    if (!ptyLib) {
      throw Object.assign(
        new Error('terminals need node-pty (npm run pty:install); this backend offers exec only'),
        {
          code: 'ENOPTY',
        },
      )
    }
    if (!Array.isArray(argv) || !argv.length || argv.some((a) => typeof a !== 'string')) {
      throw new Error('argv must be a non-empty array of strings')
    }
    envArgs(env) // names checked (ptyArgs builds the same arguments)
    const workdir = cwd ? inWorkdir(cfg.workdir, cwd) : cfg.workdir
    await locked(session, () => ensure(session))
    lastUsed.set(session, Date.now())
    const id = crypto.randomBytes(6).toString('hex')
    const pidFile = `/tmp/.sbc-pty-${id}`
    const args = ptyArgs(cfg, cname(session), { argv, env, workdir, pidFile })
    debug('podman exec (pty)', { session, id, argv: argv.join(' ') })
    const p = (ptyLib as PtyLib).spawn(cfg.podman, args, {
      name: 'xterm-256color',
      cols: clampInt(cols, 10, 500, 80),
      rows: clampInt(rows, 4, 300, 24),
      env: process.env,
    })
    const touch = () => lastUsed.has(session) && lastUsed.set(session, Date.now())
    const dataFns: Array<(d: string) => void> = []
    const exitFns: Array<(code: number | null) => void> = []
    let exited: { code: number | null } | null = null
    const early: string[] = []
    p.onData((d) => {
      touch()
      if (!dataFns.length) {
        early.push(d)
      }
      for (const fn of dataFns) {
        fn(d)
      }
    })
    const set = ptys.get(session) || new Set()
    ptys.set(session, set)
    const handle: EngineTerm = {
      id,
      /** Type into the terminal (counts as use). */
      write: (data: unknown) => {
        if (!exited) {
          touch()
          p.write(String(data))
        }
      },
      /** Resize the terminal (columns and rows clamped). */
      resize: (c: unknown, r: unknown) => {
        if (!exited) {
          p.resize(clampInt(c, 10, 500, 80), clampInt(r, 4, 300, 24))
        }
      },
      /** End the shell's session in the container, then the podman client. */
      kill: async () => {
        if (exited) {
          return
        }
        // end the shell's whole session in the container, then the podman client
        await podmanOnce(['exec', cname(session), 'sh', '-c', PTY_KILL_SH, 'sh', pidFile]).catch(
          () => {},
        )
        try {
          p.kill('SIGHUP')
        } catch {
          // already gone
        }
        setTimeout(() => {
          if (!exited) {
            try {
              p.kill('SIGKILL')
            } catch {
              // already gone
            }
          }
        }, 2000).unref?.()
      },
      /** Listen to the terminal's output (gets what arrived before, first). */
      onData: (fn) => {
        dataFns.push(fn)
        for (const d of early.splice(0)) {
          fn(d)
        }
      },
      /** Listen for the exit (called at once when it has exited). */
      onExit: (fn) => {
        if (exited) {
          fn(exited.code)
        } else {
          exitFns.push(fn)
        }
      },
    }
    set.add(handle)
    p.onExit(({ exitCode, signal }) => {
      const code = signal ? null : exitCode
      exited = { code }
      set.delete(handle)
      touch()
      debug('pty exit', { session, id, exitCode, signal })
      for (const fn of exitFns) {
        fn(code)
      }
    })
    return handle
  }

  /**
   * Stop a session's container but keep its files (archived chats).
   */
  async function release(session: string) {
    lastUsed.delete(session)
    await killContainer(session)
  }

  /** Commands running and terminals open now, by session (managed mode's busy report). */
  function busyNow(): string[] {
    const out = [...busy].map((s) => `command running in ${s}`)
    for (const [s, set] of ptys) {
      if (set.size) {
        out.push(`${set.size} terminal(s) open in ${s}`)
      }
    }
    return out
  }

  return {
    busy: busyNow,
    capabilities,
    health,
    release,
    restartAll,
    exec,
    spawn: spawnProcess,
    pty,
    ptyReady,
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
