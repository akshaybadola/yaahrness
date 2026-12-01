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

const NAME_RE = /^[A-Za-z0-9._-]{1,64}$/
const BRANCH_RE = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,200}$/

/**
 * Run a command, resolving with stdout (Buffer). Rejects with stderr in the message.
 *
 * @param {string} cmd
 * @param {string[]} args
 * @param {{cwd?: string, maxBuffer?: number, env?: object}} [opts]
 * @returns {Promise<Buffer>}
 */
export function run(cmd, args, opts = {}) {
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
export const git = async (dir, args, opts) =>
  String(await run('git', ['-C', dir, ...args], opts)).trim()

/**
 * The configured roots as a Map name -> absolute path (`~` expanded).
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
 * Resolve `root:rel` to a real host path inside the root (realpath; `..` and symlink escapes are
 * refused). With `{create: true}` a missing last component is allowed (for applying a new repo).
 *
 * @param {Map<string, string>} roots
 * @param {string} root
 * @param {string} rel
 * @param {{create?: boolean}} [opts]
 * @returns {Promise<{host: string, root: string, path: string, exists: boolean}>}
 */
export async function resolveUnder(roots, root, rel, { create = false } = {}) {
  if (!roots.has(root)) {
    throw new Error(
      `unknown root ${JSON.stringify(root)} (configured: ${[...roots.keys()].join(', ') || 'none'})`,
    )
  }
  const clean = String(rel ?? '').replace(/\/+$/, '')
  if (clean.startsWith('/') || clean.includes('\0') || clean.split('/').includes('..')) {
    throw new Error(`path must be relative to the root, without "..": ${clean}`)
  }
  const base = await fs.promises.realpath(roots.get(root))
  const inside = (p) => p === base || p.startsWith(base + path.sep)
  const want = path.join(base, clean)
  let host
  let exists = true
  try {
    host = await fs.promises.realpath(want)
  } catch (e) {
    if (!create || e.code !== 'ENOENT') {
      throw new Error(`${root}:${clean} does not exist`)
    }
    const parent = await fs.promises.realpath(path.dirname(want))
    host = path.join(parent, path.basename(want))
    exists = false
  }
  if (!inside(host)) {
    throw new Error(`${root}:${clean} leaves its root (symlink?)`)
  }
  return { host, root, path: clean, exists }
}

/**
 * A git repository at `root:rel` (its top level must be that folder).
 *
 * @param {Map<string, string>} roots
 * @param {string} root
 * @param {string} rel
 * @returns {Promise<{host: string, root: string, path: string}>}
 */
export async function resolveRepo(roots, root, rel) {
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
  return { host: r.host, root, path: r.path }
}

/** Check a sandbox repo folder name. */
export function checkName(name) {
  if (!NAME_RE.test(String(name)) || name === '.harness' || name === '.' || name === '..') {
    throw new Error(`repo name must match ${NAME_RE}: ${name}`)
  }
  return name
}

/** Check a branch name (git check-ref-format subset). */
export function checkBranch(b) {
  if (!BRANCH_RE.test(String(b)) || b.endsWith('.lock') || b.endsWith('/')) {
    throw new Error(`invalid branch name: ${b}`)
  }
  return b
}

/**
 * Pack one branch of a host repo for the sandbox: a fresh `--single-branch` clone (optionally
 * shallow) with no remote and no hooks, as a tar of its `.git`. The sandbox gets history and
 * files of that branch only, never the host's config, hooks, other refs or path.
 *
 * @param {string} host  repo top folder
 * @param {{branch?: string, depth?: number}} opts  branch default: the checked-out one
 * @returns {Promise<{tar: Buffer, base: string, branch: string, shallow: boolean}>}
 */
export async function packRepo(host, { branch, depth } = {}) {
  let br = branch
  if (!br) {
    try {
      br = await git(host, ['symbolic-ref', '--short', 'HEAD'])
    } catch {
      throw new Error('the repository has a detached HEAD; give a branch')
    }
  }
  checkBranch(br)
  const base = await git(host, ['rev-parse', '--verify', `refs/heads/${br}^{commit}`]).catch(() => {
    throw new Error(`no branch ${br}`)
  })
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sbxgit-'))
  try {
    const dst = path.join(tmp, 'r')
    const args = ['clone', '-q', '--no-local', '--single-branch', '--no-checkout', '--branch', br]
    if (depth > 0) {
      args.push('--depth', String(Math.floor(depth)))
    }
    await run('git', [...args, '--template=', `file://${host}`, dst])
    await git(dst, ['remote', 'remove', 'origin'])
    await git(dst, ['update-ref', `refs/remotes/host/${br}`, base])
    await fs.promises.rm(path.join(dst, '.git', 'hooks'), { recursive: true, force: true })
    const tar = await run('tar', ['-C', path.join(dst, '.git'), '-cf', '-', '.'], {
      maxBuffer: 2 * 1024 * 1024 * 1024,
    })
    return { tar, base, branch: br, shallow: depth > 0 }
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true })
  }
}

/**
 * Bundle of the commits of a branch since `since` (which the sandbox repo already has), for
 * updating an imported repo. Null when there is nothing new.
 *
 * @param {string} host
 * @param {string} branch
 * @param {string} since  commit sha
 * @returns {Promise<{bundle: Buffer, base: string}|null>}
 */
export async function bundleSince(host, branch, since) {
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
 *
 * @param {string} host  target folder
 * @param {Buffer} bundle  from repo_export (ref refs/harness/export)
 * @param {string} branch  new branch name (must not exist)
 * @param {{create?: boolean}} [opts]
 * @returns {Promise<{head: string, created: boolean}>}
 */
export async function applyBundle(host, bundle, branch, { create = false } = {}) {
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
    await git(host, ['bundle', 'verify', '-q', file]).catch((e) => {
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
