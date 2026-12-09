/**
 * Host side of sandbox-git: resolving repos under the configured roots and the git commands that
 * run on the host (packing a repo for the sandbox, verifying and fetching an exported bundle).
 * Nothing here runs code from the sandbox: bundles are data, and `git fetch` runs no hooks of the
 * bundle's repo.
 *
 * Example:
 *   const roots = parseRoots([{ name: 'src', path: '~/src' }])
 *   const repo = await resolveRepo(roots, 'src', 'lm_scorer')   // {host, root, path}
 *   const pack = await packRepo(repo.host, { branch: 'main', depth: 50 })   // {tar, base, branch, shallow}
 */
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NAME_RE, checkRelative, insideRoot, parseRoots, unknownRoot } from '../../sdk/roots.ts'

export { parseRoots }
const BRANCH_RE = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,200}$/

/**
 * Run a command, resolving with stdout (Buffer). Rejects with stderr in the message.
 */
export function run(
  cmd: string,
  args: string[],
  opts: { cwd?: string; maxBuffer?: number; env?: Record<string, string> } = {},
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      {
        encoding: 'buffer',
        maxBuffer: opts.maxBuffer || 64 * 1024 * 1024,
        cwd: opts.cwd,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...opts.env },
      },
      (err, stdout, stderr) => {
        if (err) {
          const msg =
            String(stderr || '')
              .trim()
              .split('\n')
              .slice(-3)
              .join(' ') || err.message
          reject(new Error(`${cmd} ${args[0]}: ${msg}`))
        } else {
          resolve(stdout)
        }
      },
    )
  })
}

/** `git -C dir ...` returning trimmed text. */
export const git = async (
  dir: string,
  args: string[],
  opts?: { cwd?: string; maxBuffer?: number; env?: Record<string, string> },
): Promise<string> => String(await run('git', ['-C', dir, ...args], opts)).trim()

/**
 * Resolve `root:rel` to a real host path inside the root (realpath; `..` and symlink escapes are
 * refused). With `{create: true}` a missing last component is allowed (for applying a new repo).
 */
export async function resolveUnder(
  roots: Map<string, string>,
  root: unknown,
  rel: unknown,
  { create = false }: { create?: boolean } = {},
): Promise<{ host: string; root: string; path: string; exists: boolean }> {
  if (typeof root !== 'string' || !roots.has(root)) {
    throw unknownRoot(roots, root)
  }
  const clean = String(rel ?? '').replace(/\/+$/, '')
  checkRelative(clean)
  const base = await fs.promises.realpath(roots.get(root) as string)
  const want = path.join(base, clean)
  let host
  let exists = true
  try {
    host = await fs.promises.realpath(want)
  } catch (e) {
    if (!create || (e as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error(`${root}:${clean} does not exist`)
    }
    const parent = await fs.promises.realpath(path.dirname(want))
    host = path.join(parent, path.basename(want))
    exists = false
  }
  if (!insideRoot(base, host)) {
    throw new Error(`${root}:${clean} leaves its root (symlink?)`)
  }
  return { host, root, path: clean, exists }
}

/**
 * A git repository at `root:rel` (its top level must be that folder).
 */
export async function resolveRepo(
  roots: Map<string, string>,
  root: unknown,
  rel: unknown,
): Promise<{ host: string; root: string; path: string }> {
  const r = await resolveUnder(roots, root, rel)
  let top
  try {
    top = await fs.promises.realpath(await git(r.host, ['rev-parse', '--show-toplevel']))
  } catch {
    throw new Error(`${root}:${r.path} is not a git repository`)
  }
  if (top !== r.host) {
    throw new Error(`${root}:${r.path} is inside the repository ${top}; give its top folder`)
  }
  return { host: r.host, root: r.root, path: r.path }
}

/** Check a sandbox repo folder name. */
export function checkName(name: unknown): string {
  const n = String(name)
  if (typeof name !== 'string' || !NAME_RE.test(n) || n === '.harness' || n === '.' || n === '..') {
    throw new Error(`repo name must match ${NAME_RE}: ${n}`)
  }
  return n
}

/** Check a branch name (git check-ref-format subset). */
export function checkBranch(b: unknown): string {
  const s = String(b)
  if (typeof b !== 'string' || !BRANCH_RE.test(s) || s.endsWith('.lock') || s.endsWith('/')) {
    throw new Error(`invalid branch name: ${s}`)
  }
  return s
}

/**
 * Pack one branch of a host repo for the sandbox: a fresh `--single-branch` clone (optionally
 * shallow) with no remote and no hooks, as a tar of its `.git`. The sandbox gets history and
 * files of that branch only, never the host's config, hooks, other refs or path.
 */
export async function packRepo(
  host: string,
  { branch, depth }: { branch?: unknown; depth?: unknown } = {},
): Promise<{ tar: Buffer; base: string; branch: string; shallow: boolean }> {
  let raw: unknown = branch
  if (!raw) {
    try {
      raw = await git(host, ['symbolic-ref', '--short', 'HEAD'])
    } catch {
      throw new Error('the repository has a detached HEAD; give a branch')
    }
  }
  const br = checkBranch(raw)
  const d = typeof depth === 'number' && depth > 0 ? Math.floor(depth) : 0
  const base = await git(host, ['rev-parse', '--verify', `refs/heads/${br}^{commit}`]).catch(() => {
    throw new Error(`no branch ${br}`)
  })
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sbxgit-'))
  try {
    const dst = path.join(tmp, 'r')
    const args = ['clone', '-q', '--no-local', '--single-branch', '--no-checkout', '--branch', br]
    if (d > 0) {
      args.push('--depth', String(d))
    }
    await run('git', [...args, '--template=', `file://${host}`, dst])
    await git(dst, ['remote', 'remove', 'origin'])
    await git(dst, ['update-ref', `refs/remotes/host/${br}`, base])
    await fs.promises.rm(path.join(dst, '.git', 'hooks'), { recursive: true, force: true })
    const tar = await run('tar', ['-C', path.join(dst, '.git'), '-cf', '-', '.'], {
      maxBuffer: 2 * 1024 * 1024 * 1024,
    })
    return { tar, base, branch: br, shallow: d > 0 }
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true })
  }
}

/**
 * Bundle of the commits of a branch since `since` (which the sandbox repo already has), for
 * updating an imported repo. Null when there is nothing new.
 */
export async function bundleSince(
  host: string,
  branch: string,
  since: string,
): Promise<{ bundle: Buffer; base: string } | null> {
  checkBranch(branch)
  const base = await git(host, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`])
  if (base === since) {
    return null
  }
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sbxgit-'))
  try {
    const file = path.join(tmp, 'u.bundle')
    await git(host, ['bundle', 'create', '-q', file, `refs/heads/${branch}`, `^${since}`])
    return { bundle: await fs.promises.readFile(file), base }
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true })
  }
}

/**
 * Fetch an exported bundle into a host repo as a new branch, without touching the working tree
 * or any existing branch. A missing target folder becomes a new repo.
 */
export async function applyBundle(
  host: string,
  bundle: Buffer,
  branch: string,
  { create = false }: { create?: boolean } = {},
): Promise<{ head: string; created: boolean }> {
  checkBranch(branch)
  let created = false
  if (create) {
    await fs.promises.mkdir(host)
    await git(host, ['init', '-q', '--template=', '-b', branch])
    created = true
  }
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sbxgit-'))
  try {
    const file = path.join(tmp, 'x.bundle')
    await fs.promises.writeFile(file, bundle)
    await git(host, ['bundle', 'verify', '-q', file]).catch((e: Error) => {
      throw new Error(
        `the bundle does not fit this repository (its base commit is missing here?): ${e.message}`,
      )
    })
    const exists = await git(host, ['rev-parse', '-q', '--verify', `refs/heads/${branch}`]).then(
      () => true,
      () => false,
    )
    if (exists) {
      throw new Error(`branch ${branch} already exists`)
    }
    const fetch = ['fetch', '-q', '--no-tags', ...(created ? ['--update-head-ok'] : [])]
    await git(host, [...fetch, file, `refs/harness/export:refs/heads/${branch}`])
    const head = await git(host, ['rev-parse', `refs/heads/${branch}`])
    if (created) {
      await git(host, ['reset', '-q', '--hard'])
    }
    return { head, created }
  } catch (e) {
    if (created) {
      await fs.promises.rm(host, { recursive: true, force: true })
    }
    throw e
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true })
  }
}
