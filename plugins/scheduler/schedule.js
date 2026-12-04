/**
 * Scheduling math for the scheduler plugin, without timers or I/O: parse a "when" text, compute the
 * next run time, list upcoming runs and decide what to do with a job that is due (possibly late).
 *
 * A parsed `when` is one of
 *   {type: 'once',  at}                       epoch ms
 *   {type: 'every', everyMs, anchor}          runs at anchor + k * everyMs (no drift)
 *   {type: 'cron',  cron, tz}                 5- or 6-field cron in an IANA time zone
 *
 * Example:
 *   const w = parseWhen('every 30m', { now: Date.now(), tz: 'Asia/Calcutta' })
 *   nextAfter(w, Date.now())                          // the next run, epoch ms
 *   upcoming(parseWhen('cron 0 9 * * 1-5', { now, tz }), now, 3)
 *   decide(job, now, { graceMs: 300000 })             // {action: 'run'|'catchup'|'skip', ...}
 */
import { Cron } from 'croner'

const UNIT = { s: 1e3, m: 60e3, h: 3600e3, d: 86400e3, w: 7 * 86400e3 }

/**
 * Parse a duration like `90s`, `10m`, `1h30m`, `2d`, `1w`.
 *
 * @param {string} text
 * @returns {number} milliseconds
 * @throws {Error} when it is not a duration
 */
export function parseDuration(text) {
  const t = String(text).trim().toLowerCase()
  if (!/^(\d+(\.\d+)?[smhdw])+$/.test(t)) {
    throw new Error(`not a duration: "${text}" (use e.g. 90s, 10m, 1h30m, 2d)`)
  }
  let ms = 0
  for (const [, n, u] of t.matchAll(/(\d+(?:\.\d+)?)([smhdw])/g)) {
    ms += Number(n) * UNIT[u]
  }
  if (!(ms > 0)) {
    throw new Error(`duration must be positive: "${text}"`)
  }
  return Math.round(ms)
}

/** A croner instance that never starts a timer of its own. */
const cron = (pattern, tz) => new Cron(pattern, { timezone: tz || undefined, paused: true })

/**
 * Parse a schedule.
 *
 * | text | meaning |
 * |---|---|
 * | `in 10m` | once, 10 minutes from now |
 * | `at 09:00` | once, the next 09:00 in `tz` |
 * | `at 2026-12-05 09:00` (or ISO `2026-12-05T09:00`, with or without an offset) | once |
 * | `every 1h` | repeating, first run one interval from now |
 * | `daily 09:00`, `weekdays 09:00` | repeating, shorthand for cron |
 * | `cron 0 9 * * 1-5` | repeating, cron in `tz` |
 *
 * @param {string} text
 * @param {{now: number, tz?: string}} opts
 * @returns {{type: string} & object}
 * @throws {Error} with a message that says what is accepted
 */
export function parseWhen(text, { now, tz }) {
  const t = String(text || '')
    .trim()
    .replace(/\s+/g, ' ')
  let m
  if ((m = /^in (\S+)$/i.exec(t))) {
    return { type: 'once', at: now + parseDuration(m[1]) }
  }
  if ((m = /^every (\S+)$/i.exec(t))) {
    const everyMs = parseDuration(m[1])
    return { type: 'every', everyMs, anchor: now }
  }
  if ((m = /^(daily|weekdays)(?: at)? (\d{1,2}):(\d{2})$/i.exec(t))) {
    const days = m[1].toLowerCase() === 'daily' ? '*' : '1-5'
    return checkCron(`${Number(m[3])} ${Number(m[2])} * * ${days}`, tz)
  }
  if ((m = /^cron (.+)$/i.exec(t))) {
    return checkCron(m[1].replace(/^["']|["']$/g, ''), tz)
  }
  if ((m = /^at (\d{1,2}):(\d{2})$/i.exec(t))) {
    const at = cron(`${Number(m[2])} ${Number(m[1])} * * *`, tz).nextRun(new Date(now))
    return { type: 'once', at: at.getTime() }
  }
  if (
    (m = /^at (\d{4}-\d{2}-\d{2})[ T](\d{1,2}:\d{2}(?::\d{2})?)(Z|[+-]\d{2}:?\d{2})?$/i.exec(t))
  ) {
    const [hh, mm, ss = '00'] = m[2].split(':')
    const iso = `${m[1]}T${hh.padStart(2, '0')}:${mm}:${ss}${m[3] || ''}`
    let at
    try {
      // croner reads a local ISO time in `tz`; it has no next run once the time has passed
      at = m[3] ? new Date(iso) : cron(iso, tz).nextRun(new Date(now - 1))
    } catch {
      throw new Error(`not a date: "${t.slice(3)}"`)
    }
    if (at && Number.isNaN(at.getTime())) {
      throw new Error(`not a date: "${t.slice(3)}"`)
    }
    if (!at || at.getTime() <= now) {
      throw new Error(`${t.slice(3)} is in the past`)
    }
    return { type: 'once', at: at.getTime() }
  }
  throw new Error(
    `cannot read "${t}": use "in 10m", "at 09:00", "at 2026-12-05 09:00", "every 1h", ` +
      `"daily 09:00", "weekdays 09:00" or "cron 0 9 * * 1-5"`,
  )
}

/** A validated cron `when`. */
function checkCron(pattern, tz) {
  try {
    cron(pattern, tz)
  } catch (e) {
    throw new Error(`bad cron "${pattern}": ${e.message}`)
  }
  return { type: 'cron', cron: pattern, tz: tz || null }
}

/**
 * The first run strictly after `t`, or null (a one-off that has passed, or past `until`).
 *
 * @param {object} when
 * @param {number} t  epoch ms
 * @param {number} [until]  epoch ms: no run after it
 * @returns {number|null}
 */
export function nextAfter(when, t, until) {
  let next = null
  if (when.type === 'once') {
    next = when.at > t ? when.at : null
  } else if (when.type === 'every') {
    const k = Math.floor((t - when.anchor) / when.everyMs) + 1
    next = when.anchor + Math.max(k, 1) * when.everyMs
  } else if (when.type === 'cron') {
    next = cron(when.cron, when.tz).nextRun(new Date(t))?.getTime() ?? null
  }
  return next != null && until != null && next > until ? null : next
}

/**
 * The next `n` runs after `t`.
 *
 * @param {object} when
 * @param {number} t
 * @param {number} [n]
 * @param {number} [until]
 * @returns {number[]}
 */
export function upcoming(when, t, n = 3, until) {
  const out = []
  let cur = t
  while (out.length < n) {
    const next = nextAfter(when, cur, until)
    if (next == null) {
      break
    }
    out.push(next)
    cur = next
  }
  return out
}

/**
 * How many runs fall in [from, to] (both included). Capped at 10 000.
 *
 * @param {object} when
 * @param {number} from
 * @param {number} to
 * @returns {number}
 */
export function countBetween(when, from, to) {
  if (to < from) {
    return 0
  }
  if (when.type === 'once') {
    return when.at >= from && when.at <= to ? 1 : 0
  }
  if (when.type === 'every') {
    const first = nextAfter(when, from - 1)
    return first > to ? 0 : Math.floor((to - first) / when.everyMs) + 1
  }
  let n = 0
  let cur = from - 1
  while (n < 10000) {
    const next = nextAfter(when, cur)
    if (next == null || next > to) {
      break
    }
    n++
    cur = next
  }
  return n
}

/**
 * Decide what a due job does now. `job.next` is the run that is due.
 *
 * - late by at most `graceMs` (a restart, a busy event loop): `run`
 * - later than that (the harness was not running, the computer slept), by `job.missed`:
 *   - `once`: one `catchup` run now (never more than one), unless `job.maxLateMs` is set and passed
 *   - `skip`: no run, the missed runs are logged
 * Either way `next` is the first run after now, so a job never fires several times in a row.
 *
 * @param {{when: object, next: number, missed: 'once'|'skip', maxLateMs?: number, until?: number}} job
 * @param {number} now
 * @param {{graceMs: number}} opts
 * @returns {{action: 'run'|'catchup'|'skip', lateMs: number, missed: number, next: number|null}}
 */
export function decide(job, now, { graceMs }) {
  const lateMs = Math.max(0, now - job.next)
  const missed = Math.max(1, countBetween(job.when, job.next, now))
  const next = nextAfter(job.when, now, job.until ?? undefined)
  if (lateMs <= graceMs) {
    return { action: 'run', lateMs, missed, next }
  }
  const tooLate = job.maxLateMs != null && lateMs > job.maxLateMs
  return { action: job.missed === 'once' && !tooLate ? 'catchup' : 'skip', lateMs, missed, next }
}

/**
 * A short human duration: 45s, 12m, 3h 5m, 2d 4h.
 *
 * @param {number} ms
 * @returns {string}
 */
export function fmtDuration(ms) {
  const s = Math.round(ms / 1000)
  if (s < 60) {
    return `${s}s`
  }
  const m = Math.round(s / 60)
  if (m < 60) {
    return `${m}m`
  }
  const h = Math.floor(m / 60)
  if (h < 48) {
    return `${h}h${m % 60 ? ` ${m % 60}m` : ''}`
  }
  return `${Math.floor(h / 24)}d${h % 24 ? ` ${h % 24}h` : ''}`
}

/**
 * A time in a zone, e.g. "2026-12-05 09:00 (Asia/Calcutta)".
 *
 * @param {number} t
 * @param {string} [tz]
 * @returns {string}
 */
export function fmtTime(t, tz) {
  const d = new Date(t)
  try {
    const s = d.toLocaleString('sv-SE', { timeZone: tz || undefined, hour12: false })
    return `${s.slice(0, 16)}${tz ? ` (${tz})` : ''}`
  } catch {
    return d.toISOString()
  }
}

/** Describe a `when` in words, for lists and approval cards. */
export function describeWhen(when) {
  if (when.type === 'once') {
    return 'once'
  }
  if (when.type === 'every') {
    return `every ${fmtDuration(when.everyMs)}`
  }
  return `cron ${when.cron}${when.tz ? ` (${when.tz})` : ''}`
}
