/**
 * The kernel's logger: levelled, timestamped lines with a scope (kernel, a plugin id, host:<group>),
 * optional key=value fields and full error descriptions (kernel/errors.js). Lines go to stderr, to
 * `<home>/logs/harness.log` (rotated at 10 MB, 3 kept) and to an in-memory ring served by
 * `GET /api/logs`.
 *
 * Level: env `HARNESS_LOG_LEVEL` or kernel config `log.level` (`debug` | `info` | `warn` | `error`,
 * default `info`). `log.file: false` turns the file off.
 *
 * Example:
 *   const log = createLogger({ level: 'debug', dir: '/tmp/logs' })
 *   const l = log.scope('llm')
 *   l.info('request', { provider: 'azure', model: 'gpt-x', messages: 3 })
 *   l.error('request failed', err)       // error with its cause chain and hint
 *   l('plain line')                      // same as l.info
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

/**
 * Create a logger.
 *
 * @param {{level?: string, dir?: string|null, stderr?: boolean}} [opts]
 * @returns {{scope: (name: string) => Function, ring: object[], level: string, setLevel: Function, file: string|null}}
 */
export function createLogger({ level = 'info', dir = null, stderr = true } = {}) {
  const state = { min: LEVELS[level] ?? LEVELS.info, level }
  const ring = []
  const file = dir ? path.join(dir, 'harness.log') : null
  if (dir) {
    try {
      fs.mkdirSync(dir, { recursive: true })
    } catch {
      /* unwritable home: log to stderr only */
    }
  }
  /** Append to the log file, rotating when it is large. */
  const toFile = (line) => {
    if (!file) {
      return
    }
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
  /** Write one record at a level. */
  const write = (lvl, scope, args) => {
    if (LEVELS[lvl] < state.min) {
      return
    }
    const ts = new Date().toISOString()
    const text = args.map(render).join(' ').replace(/ \n/g, '\n')
    const line = `${ts} ${lvl.toUpperCase().padEnd(5)} [${scope}] ${text}`
    ring.push({ ts, level: lvl, scope, text })
    if (ring.length > RING) {
      ring.shift()
    }
    if (stderr) {
      process.stderr.write(line + '\n')
    }
    toFile(line)
  }
  return {
    ring,
    file,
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
      f.isDebug = () => state.min <= LEVELS.debug
      return f
    },
  }
}
