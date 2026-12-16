/**
 * Named host folders ("roots") that a plugin may hand out pieces of: sandbox-podman's read-only
 * data mounts and sandbox-git's repos. Shared so that both read the setting the same way and
 * check containment the same way (realpath, so `..` and symlinks cannot leave a root).
 *
 * Example:
 *   const roots = parseRoots([{ name: 'data', path: '~/data' }])   // Map { 'data' => '/home/alice/data' }
 *   insideRoot('/home/alice/data', '/home/alice/data/x')               // true
 */
import fs from 'node:fs'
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

/** Where the harness keeps what no plugin may see (refusedFolder). */
export interface Protected {
  /** the harness data dir (sessions, blobs, the API token, every plugin's data) */
  home: string
  /** the config file (API keys); it may live outside the data dir */
  configPath: string | null
  /** a plugin's own data dir: allowed although it is inside `home` */
  dataDir?: string | undefined
}

/**
 * Why a host folder may never be handed to a plugin or a sandbox, or null when it may: `/`,
 * anything that contains the harness data dir or sits inside it (except `dataDir`), and the config
 * file or a folder holding it. Symlinks are followed (bind mounts follow them too), so a link to
 * the data dir is refused like the folder itself.
 *
 * Example:
 *   refusedFolder('/home/alice', { home: '/home/alice/harness/harness-data', configPath: null })
 *   // 'it contains the harness data dir'
 */
export function refusedFolder(p: string, where: Protected): string | null {
  // bwrap binds what a path points to: judge the real path as well as the written one, so a
  // symlink to (or into) the harness data dir is refused like the folder itself
  /** The real path of `x` (symlinks resolved), or `x` itself when it does not exist. */
  const real = (x: string) => {
    try {
      return fs.realpathSync(x)
    } catch {
      return path.resolve(x) // missing: nothing to follow (bwrap skips missing --ro-bind-try)
    }
  }
  const homes = [...new Set([path.resolve(where.home), real(where.home)])]
  const owns = where.dataDir ? [...new Set([path.resolve(where.dataDir), real(where.dataDir)])] : []
  const configs = where.configPath
    ? [...new Set([path.resolve(where.configPath), real(where.configPath)])]
    : []
  for (const abs of new Set([path.resolve(p), real(p)])) {
    if (owns.some((own) => abs === own || abs.startsWith(own + path.sep))) {
      continue
    }
    for (const home of homes) {
      if (abs === '/' || abs === home || home.startsWith(abs + path.sep)) {
        return 'it contains the harness data dir'
      }
      if (abs.startsWith(home + path.sep)) {
        return 'it is inside the harness data dir'
      }
    }
    // the config file holds API keys and may live outside the data dir (the project root)
    for (const file of configs) {
      if (abs === file || file.startsWith(abs + path.sep)) {
        return 'it contains the config file (API keys)'
      }
    }
  }
  return null
}
