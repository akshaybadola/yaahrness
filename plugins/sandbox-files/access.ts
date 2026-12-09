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

const LEVEL = { none: 0, r: 1, rw: 2 } as const

export type AccessLevel = keyof typeof LEVEL

/** Is `a` one of the access levels (`none`, `r`, `rw`)? Own keys only: not `toString`. */
const isLevel = (a: unknown): a is AccessLevel => typeof a === 'string' && Object.hasOwn(LEVEL, a)

/** A rule as configured: `{path: glob, access, approve?}`. */
export interface RuleSpec {
  path: string
  access: AccessLevel
  approve?: boolean
}

/** A compiled rule. */
export interface Rule {
  path: string
  access: AccessLevel
  approve: boolean
  match: GlobMatcher
}

/** A compiled glob: `test(path)` over workdir-relative POSIX paths. */
export interface GlobMatcher {
  readonly glob: string
  test(path: string): boolean
}

/** Glob tokens: a literal char, `?` (one char but "/"), `*` (a run without "/"), `**` (anything), `**\/` (zero or more whole folders). */
type Token = { lit: string } | '?' | '*' | '**' | '**/'

/** Longest glob accepted (a rule or a model-given filter). */
const MAX_GLOB = 1000

/**
 * Compile a glob: `*` (no slash), `**` (any depth), `?`; a pattern without a slash matches the
 * basename anywhere, a trailing `/` matches everything below a folder.
 *
 * Matched by dynamic programming in O(tokens × path length), not by a RegExp: globs come from the
 * model too (fs_list, fs_search), and a RegExp of many `*` or `**\/` backtracks exponentially
 * (18 stars took 14 s on a 40-character path), freezing the kernel's event loop.
 *
 * @throws Error for a glob longer than 1000 characters
 */
export function globMatcher(glob: string): GlobMatcher {
  let g = String(glob).trim().replace(/^\.\//, '')
  if (g.length > MAX_GLOB) {
    throw new Error(`glob longer than ${MAX_GLOB} characters`)
  }
  if (g.endsWith('/')) {
    g += '**'
  }
  const tokens: Token[] = g.includes('/') ? [] : ['**/'] // unanchored: the basename anywhere
  for (let i = 0; i < g.length; i++) {
    const c = g[i] as string
    if (c === '*' && g[i + 1] === '*') {
      const slash = g[i + 2] === '/'
      tokens.push(slash ? '**/' : '**')
      i += slash ? 2 : 1
    } else if (c === '*' || c === '?') {
      tokens.push(c)
    } else {
      tokens.push({ lit: c })
    }
  }
  return { glob: g, test: (path: string) => matchTokens(tokens, String(path)) }
}

/**
 * Do the tokens match all of `s`? `m[i][j]`: tokens from i match s from j; `f[i][j]` (for `**\/`):
 * some "/" at k >= j with tokens from i+1 matching s from k+1.
 */
function matchTokens(tokens: Token[], s: string): boolean {
  const n = s.length
  let next = new Uint8Array(n + 2) // row i+1
  next[n] = 1 // no tokens left: matches only the end
  for (let i = tokens.length - 1; i >= 0; i--) {
    const t = tokens[i] as Token
    const row = new Uint8Array(n + 2)
    let tail = 0 // for '**/': OR over k >= j of (s[k] === '/' && next[k+1])
    for (let j = n; j >= 0; j--) {
      if (t === '**/') {
        if (j < n && s[j] === '/' && next[j + 1]) {
          tail = 1
        }
        row[j] = next[j] || tail ? 1 : 0
      } else if (t === '**') {
        row[j] = next[j] || (j < n && row[j + 1]) ? 1 : 0
      } else if (t === '*') {
        row[j] = next[j] || (j < n && s[j] !== '/' && row[j + 1]) ? 1 : 0
      } else if (t === '?') {
        row[j] = j < n && s[j] !== '/' && next[j + 1] ? 1 : 0
      } else {
        row[j] = j < n && s[j] === t.lit && next[j + 1] ? 1 : 0
      }
    }
    next = row
  }
  return next[0] === 1
}

/**
 * Normalize a path the model gave into a workdir-relative POSIX path, or throw.
 *
 * @throws {Error} for paths outside the workdir
 */
export function normalizePath(p: unknown, workdir = '/work'): string {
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
  default: AccessLevel
  rules: Rule[]
  /**
   * @throws {Error} on a bad rule
   */
  constructor(cfg: { default?: unknown; rules?: unknown[] | undefined } = {}) {
    const d = cfg.default || 'rw'
    if (!isLevel(d)) {
      throw new Error(`default access must be none, r or rw`)
    }
    this.default = d
    this.rules = (cfg.rules || []).map((r) => Access.rule(r))
  }

  /**
   * Validate and compile one rule.
   */
  static rule(r: unknown): Rule {
    const o = r as Partial<RuleSpec> | null
    if (!o || typeof o.path !== 'string' || !o.path.trim() || !isLevel(o.access)) {
      throw new Error(`bad rule ${JSON.stringify(r)}: needs {path, access: none|r|rw}`)
    }
    return { path: o.path, access: o.access, approve: !!o.approve, match: globMatcher(o.path) }
  }

  /**
   * A copy with extra rules appended (they win over earlier ones).
   */
  extend(rules: unknown[] | undefined, dflt?: unknown): Access {
    const a = new Access({ default: dflt || this.default })
    a.rules = [...this.rules, ...(rules || []).map((r) => Access.rule(r))]
    return a
  }

  /**
   * Effective access of a path: the last matching rule, else the default.
   */
  of(rel: string): { access: AccessLevel; approve: boolean; rule: string | null } {
    let hit: Rule | null = null
    for (const r of this.rules) {
      if (r.match.test(rel)) {
        hit = r
      }
    }
    return hit
      ? { access: hit.access, approve: hit.approve, rule: hit.path }
      : { access: this.default, approve: false, rule: null }
  }

  /**
   * May `rel` be read ('r') or written ('w')?
   */
  check(rel: string, mode: 'r' | 'w'): { ok: boolean; approve?: boolean; reason?: string } {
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
  toJSON(): { default: AccessLevel; rules: RuleSpec[] } {
    return {
      default: this.default,
      rules: this.rules.map(({ path: p, access, approve }) => ({ path: p, access, approve })),
    }
  }
}
