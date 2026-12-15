/**
 * The limits a workspace may set for its chats' sandboxes (`sandbox-podman` section, `limits`):
 * a short, checked list. Anything that decides what runs on the host (extra podman arguments,
 * env files, the podman binary, the workdir and mount folder the other plugins have cached) is
 * not here and is refused by name.
 *
 * Example:
 *   normalizeLimits({ cpus: '4', timeoutMs: 600000 }, { managed: false })
 *   // { cpus: '4', timeoutMs: 600000 }
 *   normalizeLimits({ runArgs: ['--privileged'] }, { managed: false })   // throws: unknown limit "runArgs"
 */
import type { SessionLimits } from './engine.ts'

/** Raw workspace limits (MB, KB and minutes, like the plugin's own settings). */
export type RawLimits = Omit<
  SessionLimits,
  'maxDirBytes' | 'maxOutput' | 'maxReadBytes' | 'idleMs'
> & { maxDirMB?: number; maxOutputKB?: number; maxReadMB?: number; idleMin?: number }

const KEYS = [
  'memory',
  'cpus',
  'pids',
  'timeoutMs',
  'maxTimeoutMs',
  'maxDirMB',
  'network',
  'image',
  'env',
  'shmMB',
  'tmpMB',
  'maxFileMB',
  'nofile',
  'idleMin',
  'maxOutputKB',
  'maxReadMB',
  'gpus',
] as const

/** Limits a managed kernel's workspace may not raise (the operator's global value is the ceiling). */
export interface Ceiling {
  managed: boolean
  /** the operator's global values, for the comparison in managed mode */
  global?: {
    memory: string
    cpus: string
    pids: number
    timeoutMs: number
    maxTimeoutMs: number
    maxDirMB: number
    /** podman's own default /dev/shm (64) and the engine's fixed file and open-file limits */
    shmMB: number
    maxFileMB: number
    nofile: number
    tmpMB: number
    idleMin: number
    maxOutputKB: number
    maxReadMB: number
  }
  /** the operator's `gpuDevice` ('' = a workspace cannot ask for a GPU) */
  gpuDevice?: string
}

/** podman memory size ("2g", "512m", plain bytes) in bytes. */
export function memBytes(s: string): number {
  const m = /^([1-9]\d{0,9})([kKmMgG]?)$/.exec(s)
  if (!m) {
    throw new Error(`memory "${s}" is not a size like 512m or 2g`)
  }
  const unit = { '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[
    (m[2] ?? '').toLowerCase() as '' | 'k' | 'm' | 'g'
  ]
  return Number(m[1]) * unit
}

/**
 * Size in MB of the operator's `--tmpfs` setting (the ceiling for a workspace's `tmpMB`): its
 * `size=` option, 256 when it has none, 0 when the tmpfs is turned off.
 *
 * Example: tmpMBOf('/tmp:rw,size=1g')   // 1024
 */
export function tmpMBOf(tmpfs: string): number {
  if (!tmpfs) {
    return 0
  }
  const m = /size=(\d+)([kKmMgG]?)/.exec(tmpfs)
  if (!m) {
    return 256
  }
  const unit = { '': 1 / 1024 ** 2, k: 1 / 1024, m: 1, g: 1024 }[
    (m[2] ?? '').toLowerCase() as '' | 'k' | 'm' | 'g'
  ]
  return Math.floor(Number(m[1]) * unit)
}

/** An integer within [min, max]. */
const int = (v: unknown, name: string, min: number, max: number): number => {
  if (!Number.isInteger(v) || (v as number) < min || (v as number) > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}`)
  }
  return v as number
}

/**
 * Check and clean a workspace's limits.
 *
 * @throws {Error} on an unknown key or a bad value; in managed mode also on a value above the
 *   operator's, and on `image`, `env` and `network` (the operator owns those)
 */
export function normalizeLimits(v: unknown, ceil: Ceiling): RawLimits {
  if (!v || typeof v !== 'object' || Array.isArray(v)) {
    throw new Error('limits must be an object')
  }
  const o = v as Record<string, unknown>
  const out: RawLimits = {}
  for (const key of Object.keys(o)) {
    if (!(KEYS as readonly string[]).includes(key)) {
      throw new Error(`unknown limit "${key}" (allowed: ${KEYS.join(', ')})`)
    }
    if (ceil.managed && ['image', 'env', 'network', 'gpus'].includes(key)) {
      throw new Error(`limit "${key}" is set by the operator in a managed kernel`)
    }
  }
  const g = ceil.global
  /** In managed mode a value may only go down. */
  const down = (name: string, n: number, cap: number | undefined) => {
    if (ceil.managed && cap !== undefined && n > cap) {
      throw new Error(`${name} cannot be above the operator's limit (${cap})`)
    }
    return n
  }
  if (o['memory'] !== undefined) {
    const b = memBytes(String(o['memory']))
    down('memory', b, g ? memBytes(g.memory) : undefined)
    out.memory = String(o['memory'])
  }
  if (o['cpus'] !== undefined) {
    const n = Number(o['cpus'])
    if (!(typeof o['cpus'] === 'string' || typeof o['cpus'] === 'number') || !(n > 0 && n <= 256)) {
      throw new Error('cpus must be a number above 0 (at most 256)')
    }
    down('cpus', n, g ? Number(g.cpus) : undefined)
    out.cpus = String(o['cpus'])
  }
  if (o['pids'] !== undefined) {
    out.pids = down('pids', int(o['pids'], 'pids', 16, 100000), g?.pids)
  }
  if (o['timeoutMs'] !== undefined) {
    out.timeoutMs = down(
      'timeoutMs',
      int(o['timeoutMs'], 'timeoutMs', 1000, 86_400_000),
      g?.timeoutMs,
    )
  }
  if (o['maxTimeoutMs'] !== undefined) {
    out.maxTimeoutMs = down(
      'maxTimeoutMs',
      int(o['maxTimeoutMs'], 'maxTimeoutMs', 1000, 86_400_000),
      g?.maxTimeoutMs,
    )
  }
  if (o['maxDirMB'] !== undefined) {
    out.maxDirMB = down('maxDirMB', int(o['maxDirMB'], 'maxDirMB', 1, 1_000_000), g?.maxDirMB)
  }
  if (o['shmMB'] !== undefined) {
    out.shmMB = down('shmMB', int(o['shmMB'], 'shmMB', 16, 262_144), g?.shmMB)
  }
  if (o['tmpMB'] !== undefined) {
    out.tmpMB = down('tmpMB', int(o['tmpMB'], 'tmpMB', 16, 1_048_576), g?.tmpMB)
  }
  if (o['maxFileMB'] !== undefined) {
    out.maxFileMB = down('maxFileMB', int(o['maxFileMB'], 'maxFileMB', 1, 1_048_576), g?.maxFileMB)
  }
  if (o['nofile'] !== undefined) {
    out.nofile = down('nofile', int(o['nofile'], 'nofile', 64, 1_048_576), g?.nofile)
  }
  if (o['idleMin'] !== undefined) {
    out.idleMin = down('idleMin', int(o['idleMin'], 'idleMin', 1, 10_080), g?.idleMin)
  }
  if (o['maxOutputKB'] !== undefined) {
    out.maxOutputKB = down(
      'maxOutputKB',
      int(o['maxOutputKB'], 'maxOutputKB', 1, 8192),
      g?.maxOutputKB,
    )
  }
  if (o['maxReadMB'] !== undefined) {
    out.maxReadMB = down('maxReadMB', int(o['maxReadMB'], 'maxReadMB', 1, 2048), g?.maxReadMB)
  }
  if (o['gpus'] !== undefined) {
    if (o['gpus'] !== 'all' && o['gpus'] !== 'none') {
      throw new Error('gpus must be "all" or "none"')
    }
    if (o['gpus'] === 'all' && !ceil.gpuDevice) {
      throw new Error('gpus "all": the operator has not configured a GPU device (gpuDevice)')
    }
    out.gpus = o['gpus']
  }
  if (o['network'] !== undefined) {
    if (!['auto', 'none', 'egress'].includes(String(o['network']))) {
      throw new Error('network must be auto, none or egress')
    }
    out.network = o['network'] as 'auto' | 'none' | 'egress'
  }
  if (o['image'] !== undefined) {
    if (
      typeof o['image'] !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,200}$/.test(o['image'])
    ) {
      throw new Error('image must be a local image name')
    }
    out.image = o['image']
  }
  if (o['env'] !== undefined) {
    const e = o['env']
    if (!e || typeof e !== 'object' || Array.isArray(e)) {
      throw new Error('env must be an object {NAME: value}')
    }
    const env: Record<string, string> = {}
    for (const [name, val] of Object.entries(e)) {
      if (
        !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name) ||
        typeof val !== 'string' ||
        val.length > 4096
      ) {
        throw new Error(`env ${name}: names are A-Z a-z 0-9 _; values are strings (4096 at most)`)
      }
      if (/^(HTTPS?|NO|ALL)_PROXY$/i.test(name)) {
        throw new Error(`env ${name} belongs to the egress policy`)
      }
      env[name] = val
    }
    out.env = env
  }
  if (out.timeoutMs !== undefined || out.maxTimeoutMs !== undefined) {
    const t = out.timeoutMs ?? 0
    const m = out.maxTimeoutMs
    if (m !== undefined && t > m) {
      throw new Error('timeoutMs cannot be above maxTimeoutMs')
    }
  }
  return out
}

/** Engine form of workspace limits (MB, KB and minutes become bytes and ms). */
export function toSession(l: RawLimits): SessionLimits {
  const { maxDirMB, maxOutputKB, maxReadMB, idleMin, ...rest } = l
  return {
    ...rest,
    ...(maxDirMB !== undefined ? { maxDirBytes: maxDirMB * 1024 * 1024 } : {}),
    ...(maxOutputKB !== undefined ? { maxOutput: maxOutputKB * 1024 } : {}),
    ...(maxReadMB !== undefined ? { maxReadBytes: maxReadMB * 1024 * 1024 } : {}),
    ...(idleMin !== undefined ? { idleMs: idleMin * 60_000 } : {}),
  }
}
