/**
 * Path access rules for sandbox-files: gitignore-like globs, the last matching rule wins.
 *
 * A rule is `{ path: '<glob>', access: 'none' | 'r' | 'rw', approve?: true }`. `approve` makes every
 * write to a matching path wait for a human, even when the session's tools mode is "auto".
 * Globs: `*` (no slash), `**` (any depth), `?`; a pattern without a slash matches the basename
 * anywhere (`*.pem`), a trailing `/` or `/**` matches everything below a folder.
 *
 * Example:
 *   const acl = new Access({ default: 'rw', rules: [{ path: '.git/**', access: 'r' }, { path: '*.pem', access: 'none' }] })
 *   acl.check('src/a.py', 'w')   // { ok: true, approve: false }
 *   acl.check('.git/HEAD', 'w')  // { ok: false, reason: '.git/HEAD is read-only (rule ".git/**")' }
 */
import path from 'node:path'

const LEVEL = { none: 0, r: 1, rw: 2 }

/**
 * Turn a glob into a RegExp over workdir-relative POSIX paths.
 *
 * @param {string} glob
 * @returns {RegExp}
 */
export function globToRegExp(glob) {
  let g = String(glob).trim().replace(/^\.\//, '')
  if (g.endsWith('/')) {
    g += '**'
  }
  const anchored = g.includes('/')
  let re = ''
  for (let i = 0; i < g.length; i++) {
    const c = g[i]
    if (c === '*' && g[i + 1] === '*') {
      const slash = g[i + 2] === '/'
      re += slash ? '(?:.*/)?' : '.*'
      i += slash ? 2 : 1
    } else if (c === '*') {
      re += '[^/]*'
    } else if (c === '?') {
      re += '[^/]'
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
  }
  return new RegExp(anchored ? `^${re}$` : `^(?:.*/)?${re}$`)
}

/**
 * Normalize a path the model gave into a workdir-relative POSIX path, or throw.
 *
 * @param {string} p  relative path, or absolute under `workdir`
 * @param {string} workdir  the sandbox workdir (e.g. /work)
 * @returns {string}  '' for the workdir itself
 * @throws {Error} for paths outside the workdir
 */
export function normalizePath(p, workdir = '/work') {
  let s = String(p ?? '').trim()
  if (!s || s === '.') {
    return ''
  }
  if (s.startsWith('/')) {
    const w = workdir.replace(/\/+$/, '')
    if (s !== w && !s.startsWith(w + '/')) {
      throw new Error(`${p} is outside the workspace (${workdir})`)
    }
    s = s.slice(w.length + 1)
  }
  const n = path.posix.normalize(s)
  if (n === '..' || n.startsWith('../') || n.startsWith('/')) {
    throw new Error(`${p} is outside the workspace`)
  }
  return n === '.' ? '' : n.replace(/\/+$/, '')
}

export class Access {
  /**
   * @param {{default?: string, rules?: object[]}} cfg
   * @throws {Error} on a bad rule
   */
  constructor(cfg = {}) {
    this.default = cfg.default || 'rw'
    if (!(this.default in LEVEL)) {
      throw new Error(`default access must be none, r or rw`)
    }
    this.rules = (cfg.rules || []).map((r) => Access.rule(r))
  }

  /**
   * Validate and compile one rule.
   *
   * @param {object} r
   * @returns {{path: string, access: string, approve: boolean, re: RegExp}}
   */
  static rule(r) {
    if (!r || typeof r.path !== 'string' || !r.path.trim() || !(r.access in LEVEL)) {
      throw new Error(`bad rule ${JSON.stringify(r)}: needs {path, access: none|r|rw}`)
    }
    return { path: r.path, access: r.access, approve: !!r.approve, re: globToRegExp(r.path) }
  }

  /**
   * A copy with extra rules appended (they win over earlier ones).
   *
   * @param {object[]} rules
   * @param {string} [dflt]
   * @returns {Access}
   */
  extend(rules, dflt) {
    const a = new Access({ default: dflt || this.default })
    a.rules = [...this.rules, ...(rules || []).map((r) => Access.rule(r))]
    return a
  }

  /**
   * Effective access of a path: the last matching rule, else the default.
   *
   * @param {string} rel  normalized path
   * @returns {{access: string, approve: boolean, rule: string|null}}
   */
  of(rel) {
    let hit = null
    for (const r of this.rules) {
      if (r.re.test(rel)) {
        hit = r
      }
    }
    return hit
      ? { access: hit.access, approve: hit.approve, rule: hit.path }
      : { access: this.default, approve: false, rule: null }
  }

  /**
   * May `rel` be read ('r') or written ('w')?
   *
   * @param {string} rel
   * @param {'r'|'w'} mode
   * @returns {{ok: boolean, approve?: boolean, reason?: string}}
   */
  check(rel, mode) {
    const a = this.of(rel)
    const need = mode === 'w' ? 2 : 1
    if (LEVEL[a.access] >= need) {
      return { ok: true, approve: mode === 'w' && a.approve }
    }
    const why = a.rule ? ` (rule "${a.rule}")` : ' (default)'
    const what = a.access === 'r' ? 'is read-only' : 'is not accessible'
    return { ok: false, reason: `${rel || '.'} ${what}${why}` }
  }

  /** Rules as plain objects, for the model and the UI. */
  toJSON() {
    return {
      default: this.default,
      rules: this.rules.map(({ path: p, access, approve }) => ({ path: p, access, approve })),
    }
  }
}
