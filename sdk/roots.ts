/**
 * Named host folders ("roots") that a plugin may hand out pieces of: sandbox-podman's read-only
 * data mounts and sandbox-git's repos. Shared so that both read the setting the same way and
 * check containment the same way (realpath, so `..` and symlinks cannot leave a root).
 *
 * Example:
 *   const roots = parseRoots([{ name: 'data', path: '~/data' }])   // Map { 'data' => '/home/joe/data' }
 *   insideRoot('/home/joe/data', '/home/joe/data/x')               // true
 */
import os from 'node:os'
import path from 'node:path'

/** A root name, a mount name (`as`). */
export const NAME_RE = /^[A-Za-z0-9._-]{1,64}$/

/** The setting: a list of `{name, path}` or an object `{name: path}`. */
export type RootsSetting =
  Array<{ name: string; path: string }> | Record<string, string> | undefined

/**
 * The configured roots as a Map name -> absolute path (`~` expanded).
 *
 * @throws Error on a bad name or an empty path
 */
export function parseRoots(value: RootsSetting): Map<string, string> {
  const entries: Array<[unknown, unknown]> = Array.isArray(value)
    ? value.map((r) => [r?.name, r?.path])
    : Object.entries(value || {})
  const roots = new Map<string, string>()
  for (const [name, p] of entries) {
    if (typeof name !== 'string' || !NAME_RE.test(name) || typeof p !== 'string' || !p) {
      throw new Error(`invalid root ${JSON.stringify({ name, path: p })}`)
    }
    roots.set(name, path.resolve(p.replace(/^~(?=$|\/)/, os.homedir())))
  }
  return roots
}

/** Is real path `p` the root `base` or inside it (both already realpath'd)? */
export const insideRoot = (base: string, p: string): boolean =>
  p === base || p.startsWith(base + path.sep)

/**
 * Check a path relative to a root: no leading `/`, no NUL, no `..` segment.
 *
 * @throws Error when it could leave the root
 */
export function checkRelative(rel: string): void {
  if (rel.startsWith('/') || rel.includes('\0') || rel.split('/').includes('..')) {
    throw new Error(`path must be relative to the root, without "..": ${rel}`)
  }
}

/** "unknown root" message listing the configured ones. */
export const unknownRoot = (roots: Map<string, string>, root: unknown): Error =>
  new Error(
    `unknown root ${JSON.stringify(root)} (configured: ${[...roots.keys()].join(', ') || 'none'})`,
  )
