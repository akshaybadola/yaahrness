/**
 * cwd/env wrapper for exec-only consoles (sandbox contract `exec`): each command is one
 * `sandbox.exec`, so the shell's working directory and exported variables are kept here and
 * replayed before the next command.
 *
 * The script restores the state (`cd`, `unset`, `export` lines), then runs the user's command on
 * its own line, so heredocs, comments and trailing backslashes behave as typed. A `trap … EXIT` on
 * a private fd (9, a copy of stdout taken before the command) writes a nonce marker followed by
 * `base64(PWD \0 env -0)`, also after `exit n`, a failing command or a syntax error. The marker
 * is cut off the output shown to the user. If it is missing (the command replaced the trap,
 * closed fd 9, or the output was truncated) the previous state is kept and `stateLost` is set.
 *
 * Example:
 *   const w = buildScript('cd src && export X=1', { cwd: '/work', env: {}, unset: [] }, 'n0nce')
 *   const r = await sandbox.exec({ session, argv: ['bash', '-c', w] })
 *   const { stdout, state } = parseResult(r.stdout, 'n0nce', baseline, prev)
 *   // state = { cwd: '/work/src', env: { X: '1' }, unset: [] }
 */

/** Exported names never carried over (the shell sets them, or they are bash internals). */
export const IGNORED = new Set(['PWD', 'OLDPWD', 'SHLVL', '_'])
/** A variable name the wrapper may export or unset. */
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * Quote a string for bash (single quotes; `'` becomes `'\''`).
 *
 * @param {string} s
 * @returns {string}
 */
export const sq = (s) => `'${String(s).replace(/'/g, "'\\''")}'`

/**
 * The marker line that starts the state block.
 *
 * @param {string} nonce  random per command, so output cannot forge it
 * @returns {string}
 */
export const marker = (nonce) => `__SBC_STATE_${nonce}__`

/**
 * Build the bash script for one command.
 *
 * @param {string} cmd  what the user typed (any bash, may span lines)
 * @param {{cwd?: string, env?: object, unset?: string[]}} state  from the previous parseResult
 * @param {string} nonce  [A-Za-z0-9]+
 * @returns {string}  pass as `['bash', '-c', script]`
 */
export function buildScript(cmd, state = {}, nonce) {
  if (!/^[A-Za-z0-9]{6,64}$/.test(String(nonce))) {
    throw new Error('wrapper nonce must be 6-64 letters or digits')
  }
  const lines = [
    'exec 9>&1',
    `__sbc_save() { __sbc_rc=$?; { printf '\\n%s\\n' '${marker(nonce)}'; { printf '%s\\0' "$PWD"; env -0; } | base64 | tr -d '\\n'; printf '\\n'; } >&9 2>/dev/null; exit $__sbc_rc; }`,
    'trap __sbc_save EXIT',
  ]
  if (state.cwd) {
    lines.push(
      `cd -- ${sq(state.cwd)} 2>/dev/null || printf 'sandbox-console: %s is gone, staying in %s\\n' ${sq(state.cwd)} "$PWD" >&2`,
    )
  }
  const unset = (state.unset || []).filter((n) => NAME_RE.test(n) && !IGNORED.has(n))
  if (unset.length) {
    lines.push(`unset -v ${unset.join(' ')}`)
  }
  for (const [name, value] of Object.entries(state.env || {})) {
    if (NAME_RE.test(name) && !IGNORED.has(name)) {
      lines.push(`export ${name}=${sq(value)}`)
    }
  }
  // the command on its own line, then a newline: it is parsed exactly as typed
  return `${lines.join('\n')}\n${cmd}\n`
}

/**
 * Decode a state block: `base64(PWD \0 K=V \0 ...)`.
 *
 * @param {string} b64
 * @returns {{cwd: string, vars: Map<string, string>} | null}
 */
export function decodeDump(b64) {
  if (!/^[A-Za-z0-9+/=]*$/.test(b64)) {
    return null
  }
  const parts = Buffer.from(b64, 'base64').toString('utf8').split('\0')
  if (parts.length < 2 || !parts[0].startsWith('/')) {
    return null
  }
  const vars = new Map()
  for (const kv of parts.slice(1)) {
    const i = kv.indexOf('=')
    if (i > 0 && NAME_RE.test(kv.slice(0, i))) {
      vars.set(kv.slice(0, i), kv.slice(i + 1))
    }
  }
  return { cwd: parts[0], vars }
}

/**
 * The state to replay, relative to the baseline environment (the one a fresh exec gets): the
 * variables that differ or were added, and the baseline ones the user removed.
 *
 * @param {{cwd: string, vars: Map<string, string>}} dump
 * @param {object} baseline  env of a fresh exec ({NAME: value})
 * @returns {{cwd: string, env: object, unset: string[]}}
 */
export function stateFromDump(dump, baseline = {}) {
  const env = {}
  for (const [k, v] of dump.vars) {
    if (!IGNORED.has(k) && !k.startsWith('BASH_FUNC_') && baseline[k] !== v) {
      env[k] = v
    }
  }
  const unset = Object.keys(baseline).filter(
    (k) => !IGNORED.has(k) && !k.startsWith('BASH_FUNC_') && !dump.vars.has(k),
  )
  return { cwd: dump.cwd, env, unset: unset.sort() }
}

/**
 * Split one exec's stdout into what the user sees and the new state.
 *
 * @param {string} stdout
 * @param {string} nonce
 * @param {object} baseline  see stateFromDump
 * @param {{cwd?: string, env?: object, unset?: string[]}} prev  kept when the block is missing
 * @returns {{stdout: string, state: object, stateLost: boolean, vars?: object}}
 *   `vars`: the full exported environment (only for the baseline probe)
 */
export function parseResult(stdout, nonce, baseline, prev = {}) {
  const tag = `\n${marker(nonce)}\n`
  const i = String(stdout).lastIndexOf(tag)
  if (i < 0) {
    return { stdout: String(stdout), state: prev, stateLost: true }
  }
  const rest = stdout.slice(i + tag.length)
  const line = rest.split('\n')[0]
  const dump = decodeDump(line.trim())
  if (!dump) {
    return { stdout: stdout.slice(0, i), state: prev, stateLost: true }
  }
  return {
    stdout: stdout.slice(0, i),
    state: stateFromDump(dump, baseline),
    stateLost: false,
    vars: Object.fromEntries(dump.vars),
  }
}
