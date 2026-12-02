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
import os from 'node:os'
import path from 'node:path'

const NAME_RE = /^[A-Za-z0-9._-]{1,64}$/

/**
 * The configured roots as a Map name -> absolute path (`~` expanded). Accepts a list of
 * `{name, path}` or an object `{name: path}`.
 *
 * @param {Array<{name: string, path: string}>|Object<string,string>|undefined} value
 * @returns {Map<string, string>}
 */
export function parseRoots(value) {
  const entries = Array.isArray(value)
    ? value.map((r) => [r.name, r.path])
    : Object.entries(value || {})
  const roots = new Map()
  for (const [name, p] of entries) {
    if (!NAME_RE.test(String(name)) || typeof p !== 'string' || !p) {
      throw new Error(`invalid root ${JSON.stringify({ name, path: p })}`)
    }
    roots.set(name, path.resolve(p.replace(/^~(?=$|\/)/, os.homedir())))
  }
  return roots
}

/**
 * Name a mount appears under (`<mountDir>/<name>`): `as`, else the last segment of its path, else
 * the root name (a whole root). Used everywhere so the names checked are the names mounted.
 *
 * @param {{root: string, path?: string, as?: string}} m
 * @returns {string}
 */
export const mountName = (m) =>
  m.as || path.basename(String(m.path ?? '').replace(/\/+$/, '')) || m.root

/**
 * Check the shape of one requested mount (no file system access).
 *
 * @param {Map<string, string>} roots
 * @param {{root: string, path?: string, as?: string}} m
 * @throws {Error} unknown root, absolute path, `..`, bad name
 */
export function checkMount(roots, m) {
  if (!m || typeof m !== 'object' || !roots.has(m.root)) {
    throw new Error(
      `unknown root ${JSON.stringify(m?.root)} (configured: ${[...roots.keys()].join(', ') || 'none'})`,
    )
  }
  const rel = String(m.path ?? '')
  if (rel.startsWith('/') || rel.includes('\0') || rel.split('/').includes('..')) {
    throw new Error(`path must be relative to the root, without "..": ${rel}`)
  }
  if (m.as !== undefined && !NAME_RE.test(m.as)) {
    throw new Error(`as must match ${NAME_RE}: ${m.as}`)
  }
}

/**
 * Resolve a requested mount to a real host folder inside its root.
 *
 * @param {Map<string, string>} roots
 * @param {{root: string, path?: string, as?: string}} m
 * @returns {Promise<{host: string, as: string, root: string, path: string}>}
 * @throws {Error} outside the root, missing, not a folder
 */
export async function resolveMount(roots, m) {
  checkMount(roots, m)
  const rel = String(m.path ?? '').replace(/\/+$/, '')
  const base = await fs.promises.realpath(roots.get(m.root))
  const host = await fs.promises.realpath(path.join(base, rel))
  if (host !== base && !host.startsWith(base + path.sep)) {
    throw new Error(`${m.root}:${rel} leaves its root (symlink?)`)
  }
  if (!(await fs.promises.stat(host)).isDirectory()) {
    throw new Error(`${m.root}:${rel} is not a folder`)
  }
  const as = mountName(m)
  return { host, as, root: m.root, path: rel }
}

/**
 * Check a whole `sandbox-podman.mounts` payload `{mounts: [...]}` (names unique).
 *
 * @param {Map<string, string>} roots
 * @param {object} payload
 */
export function checkPayload(roots, payload) {
  for (const key of Object.keys(payload)) {
    if (key !== 'mounts') {
      throw new Error(`unknown key ${key}`)
    }
  }
  if (!Array.isArray(payload.mounts)) {
    throw new Error('mounts must be a list')
  }
  const names = new Set()
  for (const m of payload.mounts) {
    checkMount(roots, m)
    const as = mountName(m)
    if (names.has(as)) {
      throw new Error(`two data folders named ${as}; set "as"`)
    }
    names.add(as)
  }
}
