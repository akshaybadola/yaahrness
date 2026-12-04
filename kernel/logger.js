/**
 * The kernel's logger: levelled, timestamped lines with a scope (kernel, a plugin id, host:<group>),
 * optional key=value fields and full error descriptions (kernel/errors.js). Lines go to the console
 * (stdout by default), to `<home>/logs/harness.log` (rotated at 10 MB, 3 kept) and to an in-memory
 * ring served by `GET /api/logs`, all at the normal level. Every record at the detail level (default
 * `debug`) also goes to `<home>/logs/kernel.log`: start-up, plugin loading, registrations, configs,
 * spawned commands. Detail lines never reach the console or harness.log unless the normal level
 * allows them.
 *
 * Levels mean: `error` something configured or requested failed and needs the operator (a plugin
 * that did not load, a broken manifest, an enabled plugin that does not exist); `warn` it works but
 * not as configured, or something was skipped or refused (a folder in a plugin dir that is not a
 * plugin, a mount not approved, an egress refusal); `info` lifecycle a user wants to see (kernel
 * started, each plugin loaded, config changes); `debug` everything else (scans, spawns, policy
 * decisions, registrations).
 *
 * Level: env `HARNESS_LOG_LEVEL` or kernel config `log.level` (`debug` | `info` | `warn` | `error`,
 * default `info`). `log.file: false` turns harness.log off. `log.console`: `"stdout"` (default),
 * `"stderr"` or `false` (`log.stderr: false` is the older spelling of false). Detail: env
 * `HARNESS_KERNEL_LOG_LEVEL` or `log.kernelLevel` (default `debug`); `log.kernelFile: false` turns
 * kernel.log off.
 *
 * Example:
 *   const log = createLogger({ level: 'debug', dir: '/tmp/logs' })
 *   const l = log.scope('llm')
 *   l.info('request', { provider: 'azure', model: 'gpt-x', messages: 3 })
 *   l.error('request failed', err)       // error with its cause chain and hint
 *   l('plain line')                      // same as l.info
 *   l.debug('config', redact(cfg))       // kernel.log only (at the default levels)
 */
import fs from 'node:fs'
import path from 'node:path'
import util from 'node:util'
import { describeError } from './errors.js'

export const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 }
const MAX_BYTES = 10 * 1024 * 1024
const RING = 1000

/** Render one log argument (errors in full, objects as key=value or JSON). */
function render(a) {
  if (a instanceof Error || (a && typeof a === 'object' && 'message' in a && 'stack' in a)) {
    const d = describeError(a)
    return `\n  ${d.text.replace(/\n/g, '\n  ')}`
  }
  if (a && typeof a === 'object' && !Array.isArray(a)) {
    return Object.entries(a)
      .map(([k, v]) => `${k}=${typeof v === 'string' && !/\s/.test(v) ? v : JSON.stringify(v)}`)
      .join(' ')
  }
  return typeof a === 'string' ? a : util.inspect(a, { depth: 3, breakLength: Infinity })
}

const SECRET = /(key|token|secret|password|passwd|credential|auth)/i

/**
 * Copy a config-like value with secret-looking keys masked, for logging.
 *
 * @param {any} v
 * @param {number} [depth]
 * @returns {any}
 */
export function redact(v, depth = 0) {
  if (depth > 6 || v === null || typeof v !== 'object') {
    return v
  }
  if (Array.isArray(v)) {
    return v.map((x) => redact(x, depth + 1))
  }
  return Object.fromEntries(
    Object.entries(v).map(([k, x]) => [
      k,
      SECRET.test(k) && x !== '' && x != null && typeof x !== 'boolean' && typeof x !== 'object'
        ? '***'
        : redact(x, depth + 1),
    ]),
  )
}

/**
 * An appender for one rotating log file (10 MB, 3 kept), or a no-op without a path.
 *
 * @param {string|null} file
 * @returns {(line: string) => void}
 */
function appender(file) {
  if (!file) {
    return () => {}
  }
  return (line) => {
    try {
      if ((fs.statSync(file, { throwIfNoEntry: false })?.size || 0) > MAX_BYTES) {
        for (let i = 2; i >= 1; i--) {
          fs.existsSync(`${file}.${i}`) && fs.renameSync(`${file}.${i}`, `${file}.${i + 1}`)
        }
        fs.renameSync(file, `${file}.1`)
      }
      fs.appendFileSync(file, line + '\n')
    } catch {
      /* best effort */
    }
  }
}

/**
 * Create a logger.
 *
 * @param {{level?: string, dir?: string|null, console?: 'stdout'|'stderr'|false,
 *   stderr?: boolean, detailLevel?: string, detailFile?: boolean}} [opts]  detail* = kernel.log
 *   (in `dir`); `stderr: false` is the older spelling of `console: false`
 * @returns {{scope: (name: string) => Function, ring: object[], level: string, setLevel: Function,
 *   file: string|null, kernelFile: string|null}}
 */
export function createLogger({
  level = 'info',
  dir = null,
  console: sink = 'stdout',
  stderr = true,
  detailLevel = 'debug',
  detailFile = true,
} = {}) {
  const state = { min: LEVELS[level] ?? LEVELS.info, level }
  const out = stderr === false || sink === false ? null : process[sink] || process.stdout
  const detailMin = LEVELS[detailLevel] ?? LEVELS.debug
  const ring = []
  if (dir) {
    try {
      fs.mkdirSync(dir, { recursive: true })
    } catch {
      /* unwritable home: log to stderr only */
    }
  }
  const file = dir ? path.join(dir, 'harness.log') : null
  const kernelFile = dir && detailFile ? path.join(dir, 'kernel.log') : null
  const toFile = appender(file)
  const toKernel = appender(kernelFile)
  /** Write one record at a level: normal sinks at the normal level, kernel.log at the detail level. */
  const write = (lvl, scope, args) => {
    const normal = LEVELS[lvl] >= state.min
    const detail = kernelFile && LEVELS[lvl] >= detailMin
    if (!normal && !detail) {
      return
    }
    const ts = new Date().toISOString()
    const text = args.map(render).join(' ').replace(/ \n/g, '\n')
    const line = `${ts} ${lvl.toUpperCase().padEnd(5)} [${scope}] ${text}`
    if (detail) {
      toKernel(line)
    }
    if (!normal) {
      return
    }
    ring.push({ ts, level: lvl, scope, text })
    if (ring.length > RING) {
      ring.shift()
    }
    out?.write(line + '\n')
    toFile(line)
  }
  return {
    ring,
    file,
    kernelFile,
    /** The current level name. */
    get level() {
      return state.level
    },
    /** Change the level at runtime. */
    setLevel(l) {
      if (LEVELS[l]) {
        state.min = LEVELS[l]
        state.level = l
      }
    },
    /**
     * A scoped logging function: call it for info, or use .debug/.info/.warn/.error.
     *
     * @param {string} name
     * @returns {Function}
     */
    scope(name) {
      /** Log at info. */
      const f = (...a) => write('info', name, a)
      f.debug = (...a) => write('debug', name, a)
      f.info = f
      f.warn = (...a) => write('warn', name, a)
      f.error = (...a) => write('error', name, a)
      /** Whether debug lines are written (to skip building expensive messages). */
      f.isDebug = () => state.min <= LEVELS.debug || (!!kernelFile && detailMin <= LEVELS.debug)
      return f
    },
  }
}
