/**
 * Usage ledger for the guard plugin: amounts per resource per local day, persisted as JSON.
 *
 * Resources are open strings. The guard plugin records `tokens` itself (from `assistant` and
 * `llm_call` usage); other plugins record theirs through the `budget` service (the training-ops
 * plugin records `vm_hours`).
 *
 * Example:
 *   const l = new Ledger({ file: '/tmp/ledger.json', timeZone: 'Asia/Kolkata' })
 *   l.add('tokens', tokensOf({ prompt_tokens: 1200, completion_tokens: 300 }))   // 1500
 *   l.add('vm_hours', 0.25)
 *   l.today()    // { day: '2026-11-22', usage: { tokens: 1500, vm_hours: 0.25 } }
 */
import fs from 'node:fs'

/**
 * Local calendar day of a timestamp in a time zone, as YYYY-MM-DD.
 *
 * @param {number} ms  epoch milliseconds
 * @param {string} timeZone  IANA zone, e.g. "Asia/Kolkata"
 * @returns {string}
 */
export function localDay(ms, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(ms))
  const get = (t) => parts.find((p) => p.type === t).value
  return `${get('year')}-${get('month')}-${get('day')}`
}

/**
 * Total tokens of a provider usage object (OpenAI or Anthropic field names).
 *
 * @param {object | undefined} usage
 * @returns {number}
 */
export function tokensOf(usage) {
  if (!usage || typeof usage !== 'object') {
    return 0
  }
  if (Number.isFinite(usage.total_tokens)) {
    return usage.total_tokens
  }
  const parts = [
    usage.prompt_tokens,
    usage.completion_tokens,
    usage.input_tokens,
    usage.output_tokens,
  ]
  return parts.filter(Number.isFinite).reduce((a, b) => a + b, 0)
}

/** Usage per resource per local day. */
export class Ledger {
  /**
   * @param {{file: string, timeZone?: string, keepDays?: number}} opts
   */
  constructor({ file, timeZone = 'Asia/Kolkata', keepDays = 60 }) {
    this.file = file
    this.timeZone = timeZone
    this.keepDays = keepDays
    this.days = {}
    if (fs.existsSync(file)) {
      try {
        this.days = JSON.parse(fs.readFileSync(file, 'utf8')).days || {}
      } catch {
        this.days = {}
      }
    }
  }

  /** Write the ledger (atomic rename), dropping days older than keepDays. */
  save() {
    const days = Object.keys(this.days).sort()
    for (const d of days.slice(0, Math.max(0, days.length - this.keepDays))) {
      delete this.days[d]
    }
    const tmp = `${this.file}.tmp`
    fs.writeFileSync(tmp, JSON.stringify({ days: this.days }))
    fs.renameSync(tmp, this.file)
  }

  /**
   * Add usage of a resource.
   *
   * @param {string} resource
   * @param {number} amount  ignored unless positive and finite
   * @param {number} [ms]  when it happened (default now)
   * @returns {number} the amount added
   */
  add(resource, amount, ms = Date.now()) {
    if (!(Number.isFinite(amount) && amount > 0)) {
      return 0
    }
    const day = localDay(ms, this.timeZone)
    this.days[day] = this.days[day] || {}
    this.days[day][resource] = (this.days[day][resource] || 0) + amount
    this.save()
    return amount
  }

  /**
   * Usage of the current local day.
   *
   * @param {number} [ms]
   * @returns {{day: string, usage: Record<string, number>}}
   */
  today(ms = Date.now()) {
    const day = localDay(ms, this.timeZone)
    return { day, usage: { ...(this.days[day] || {}) } }
  }
}
