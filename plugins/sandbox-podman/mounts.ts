/**
 * Read-only data folders for sandbox sessions: named host roots (server setting `mountRoots`) and
 * the per-session choice (event `sandbox-podman.mounts`, latest wins). Every path is resolved with
 * realpath and must stay inside its root, so `..` and symlinks cannot reach other host folders.
 *
 * Example:
 *   const roots = parseRoots([{ name: 'data', path: '/mnt/data' }])
 *   await resolveMount(roots, { root: 'data', path: 'sandi' })
 *   // -> { host: '/mnt/data/sandi', as: 'sandi', root: 'data', path: 'sandi' }
 */
import fs from 'node:fs'
import path from 'node:path'
import { NAME_RE, checkRelative, insideRoot, parseRoots, unknownRoot } from '../../sdk/roots.ts'

export { parseRoots }

/** One requested data folder: `path` inside root `root`, mounted as `as`. */
export interface MountSpec {
  root: string
  path?: string
  as?: string
}

/** A resolved mount: the real host folder and the name it appears under. */
export interface ResolvedMount {
  host: string
  as: string
  root: string
  path: string
}

/**
 * Name a mount appears under (`<mountDir>/<name>`): `as`, else the last segment of its path, else
 * the root name (a whole root). Used everywhere so the names checked are the names mounted.
 */
export const mountName = (m: MountSpec): string =>
  m.as || path.basename(String(m.path ?? '').replace(/\/+$/, '')) || m.root

/**
 * Check the shape of one requested mount (no file system access).
 *
 * @throws {Error} unknown root, absolute path, `..`, bad name
 */
export function checkMount(roots: Map<string, string>, m: unknown): asserts m is MountSpec {
  const o = m as Partial<MountSpec> | null
  if (!o || typeof o !== 'object' || typeof o.root !== 'string' || !roots.has(o.root)) {
    throw unknownRoot(roots, o?.root)
  }
  checkRelative(String(o.path ?? ''))
  if (o.as !== undefined && (typeof o.as !== 'string' || !NAME_RE.test(o.as))) {
    throw new Error(`as must match ${NAME_RE}: ${String(o.as)}`)
  }
  // "." or ".." would mount over the mount folder itself or its parent inside the container
  if (/^\.+$/.test(mountName(o as MountSpec))) {
    throw new Error(`a data folder cannot be named "${mountName(o as MountSpec)}"; set "as"`)
  }
}

/**
 * Resolve a requested mount to a real host folder inside its root. `refused(host)` names why a
 * folder may never be mounted (the harness data dir, the config file: sdk/roots.ts refusedFolder),
 * so a root such as `~` still cannot hand out the folder holding them.
 *
 * @throws {Error} outside the root, missing, not a folder, refused
 */
export async function resolveMount(
  roots: Map<string, string>,
  m: unknown,
  refused: (host: string) => string | null = () => null,
): Promise<ResolvedMount> {
  checkMount(roots, m)
  const rel = String(m.path ?? '').replace(/\/+$/, '')
  const base = await fs.promises.realpath(roots.get(m.root) as string)
  const host = await fs.promises.realpath(path.join(base, rel))
  if (!insideRoot(base, host)) {
    throw new Error(`${m.root}:${rel} leaves its root (symlink?)`)
  }
  if (!(await fs.promises.stat(host)).isDirectory()) {
    throw new Error(`${m.root}:${rel} is not a folder`)
  }
  const why = refused(host)
  if (why) {
    throw new Error(`${m.root}:${rel || '.'} cannot be mounted: ${why}`)
  }
  const as = mountName(m)
  return { host, as, root: m.root, path: rel }
}

/**
 * Check a whole `sandbox-podman.mounts` payload `{mounts: [...]}` (names unique).
 */
export function checkPayload(
  roots: Map<string, string>,
  payload: unknown,
): asserts payload is { mounts: MountSpec[] } {
  if (!payload || typeof payload !== 'object') {
    throw new Error('payload must be an object {mounts: [...]}')
  }
  const o = payload as { mounts?: unknown }
  for (const key of Object.keys(o)) {
    if (key !== 'mounts') {
      throw new Error(`unknown key ${key}`)
    }
  }
  if (!Array.isArray(o.mounts)) {
    throw new Error('mounts must be a list')
  }
  const names = new Set<string>()
  for (const m of o.mounts as unknown[]) {
    checkMount(roots, m)
    const as = mountName(m)
    if (names.has(as)) {
      throw new Error(`two data folders named ${as}; set "as"`)
    }
    names.add(as)
  }
}
