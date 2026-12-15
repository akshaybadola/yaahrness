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

/** Raw workspace limits (maxDirMB in MB, like the plugin's own setting). */
export type RawLimits = Omit<SessionLimits, 'maxDirBytes'> & { maxDirMB?: number }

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
  }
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
    if (ceil.managed && ['image', 'env', 'network'].includes(key)) {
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

/** Engine form of workspace limits (maxDirMB becomes bytes). */
export function toSession(l: RawLimits): SessionLimits {
  const { maxDirMB, ...rest } = l
  return { ...rest, ...(maxDirMB !== undefined ? { maxDirBytes: maxDirMB * 1024 * 1024 } : {}) }
}
