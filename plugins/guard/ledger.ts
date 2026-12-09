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
 */
export function localDay(ms: number, timeZone: any) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(ms))
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? ''
  return `${get('year')}-${get('month')}-${get('day')}`
}

/**
 * Total tokens of a provider usage object (OpenAI or Anthropic field names).
 */
export function tokensOf(usage: any) {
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
/** Resource names a ledger accepts (they become object keys). */
const RESOURCE_RE = /^[A-Za-z0-9_.-]{1,64}$/

export class Ledger {
  readonly file: string
  readonly timeZone: string
  readonly keepDays: number
  days: Record<string, Record<string, number>> = {}

  /** Load or start the ledger file; days are counted in `timeZone`, the newest `keepDays` kept. */
  constructor({
    file,
    timeZone = 'Asia/Kolkata',
    keepDays = 60,
  }: {
    file: string
    timeZone?: string
    keepDays?: number
  }) {
    this.file = file
    this.timeZone = timeZone
    this.keepDays = keepDays
    if (fs.existsSync(file)) {
      try {
        this.days = JSON.parse(fs.readFileSync(file, 'utf8')).days || {}
      } catch {
        this.days = {} // ignore: an unreadable ledger starts empty (usage is advisory)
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
   */
  add(resource: string, amount: number, ms: number = Date.now()): number {
    if (!(Number.isFinite(amount) && amount > 0) || !RESOURCE_RE.test(String(resource))) {
      return 0
    }
    const day = localDay(ms, this.timeZone)
    const d = (this.days[day] ||= {})
    d[resource] = (d[resource] || 0) + amount
    this.save()
    return amount
  }

  /**
   * Usage of the current local day.
   */
  today(ms: number = Date.now()): { day: string; usage: Record<string, number> } {
    const day = localDay(ms, this.timeZone)
    return { day, usage: { ...(this.days[day] || {}) } }
  }
}
