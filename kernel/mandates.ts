/**
 * Mandates: human-approved envelopes that let tool calls run without a card when they fit.
 *
 * A mandate belongs to one chat. It is proposed (by the UI's human route), approved by the user
 * while the chat has no agent activity yet, and from then on can only get narrower. When the
 * dispatcher would ask a human about a call, it asks `cover()` first: a rule covers the call when
 * the mandate is active and unexpired, the rule has calls left, and the tool owner's envelope
 * check (or, for a tool without one, the rule's argument schema) accepts the arguments. Anything
 * unclear fails closed: the call gets a card as before.
 *
 * Only kernel code writes the `mandate` and `mandate_use` events; plugins get `propose` (in a chat
 * they created) and nothing else. Approving is a human route (kernel/routes.ts).
 *
 * Example:
 *   const m = mandates.propose(session, { title: 'sweep', expires: now + 3600,
 *     rules: [{ tool: 'echo', maxCalls: 3, envelope: { args: { properties: { text: { const: 'hi' } } } } }] })
 *   await mandates.approve(m.id)
 *   await mandates.cover(session, { id: 'c1', name: 'echo', args: { text: 'hi' } }, spec, {})
 *   // { mandate: m.id, rule: 'r1', cost: 1 }
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

/** A rule: one tool, how often, and what its arguments may be (the tool owner defines `envelope`). */
export interface MandateRule {
  id: string
  tool: string
  maxCalls?: number
  envelope?: { args?: ArgsEnvelope; [k: string]: unknown }
}
export type MandateStatus = 'proposed' | 'active' | 'revoked' | 'expired' | 'exhausted'
export interface Mandate {
  id: string
  session: string
  title: string
  created: number
  expires: number
  status: MandateStatus
  approvedBy?: 'user'
  approvedAt?: number
  /** which commits a trainer-like tool may act on: `approved`, `any` or `branch <glob>` */
  commit: string
  /**
   * Runs the `tasks` plugin may start in this chat without a user message (autopilot), and the
   * most model/tool steps each may take. Absent: no autopilot. Frozen after approval; only
   * `runs` can go down. The plugin counts the runs it started from the chat's log.
   */
  autopilot?: { runs: number; maxStepsPerRun: number }
  rules: MandateRule[]
  /** calls (cost) per rule id */
  used: Record<string, number>
  /** what the tool owners pinned at approval (`envelope.pin`), per rule id */
  pinned: Record<string, unknown>
}

/** What a user or plugin proposes. */
export interface MandateDraft {
  title?: unknown
  expires?: unknown
  commit?: unknown
  autopilot?: unknown
  rules?: unknown
}

/** What a tool owner may register next to a tool (`ToolSpec.envelope`). */
export interface EnvelopeSpec {
  /** accept or refuse a call: true, `{ok, reason?, cost?}`, or a string (the refusal reason) */
  check?: (envelope: unknown, args: Record<string, unknown>, ctx: EnvelopeCtx) => unknown
  /** snapshot something at approval (e.g. the deployed commit); handed back to `check` as `ctx.pinned` */
  pin?: (envelope: unknown, ctx: { session: string; mandate: string; commit: string }) => unknown
  /** longest wait for `check` and `pin`, ms (default 5000, at most 30000): a check that asks a VM needs more */
  timeoutMs?: number
  /** refuse a malformed envelope when it is proposed: a reason, or nothing */
  validate?: (envelope: unknown) => unknown
}
export interface EnvelopeCtx {
  session: string
  tool: string
  rule: string
  mandate: { id: string; commit: string; approvedAt: number }
  pinned: unknown
}

export interface ArgsEnvelope {
  properties?: Record<string, ArgRule>
  required?: string[]
  additionalProperties?: boolean
}
interface ArgRule {
  const?: unknown
  enum?: unknown[]
  type?: 'string' | 'integer' | 'number' | 'boolean' | 'array' | 'object'
  minimum?: number
  maximum?: number
  maxLength?: number
  pattern?: string
}

/** A refusal with an HTTP status for the routes. */
export class MandateError extends Error {
  status: number
  /** A refusal with the HTTP status a route answers with. */
  constructor(message: string, status = 400) {
    super(message)
    this.status = status
  }
}

interface SessionLike {
  readAll(): Array<{ kind: string; actor?: string; payload?: any }>
  append(kind: string, payload: object, opts?: { actor?: string; origin?: string }): unknown
}
export interface MandatesDeps {
  /** state directory: `<dir>/mandates.json` (0600) */
  dir: string
  store: { open(id: string): SessionLike | null | undefined }
  tools: { specs: Map<string, { envelope?: EnvelopeSpec; tier?: string; owner?: string }> }
  log?: { warn(msg: string, f?: object): void; info(msg: string, f?: object): void }
  /** seconds since the epoch (tests set it) */
  now?: () => number
  /** longest wait for a tool owner's check / pin / validate */
  checkTimeoutMs?: number
  /** longest life of a mandate, seconds */
  maxSpanS?: number
}

const FILE_VERSION = 1
const MAX_RULES = 50
/** Most autopilot runs and steps per run a mandate may grant. */
export const MAX_AUTOPILOT_RUNS = 100
export const MAX_AUTOPILOT_STEPS = 50
const MAX_ENVELOPE_BYTES = 20_000
const TOOL_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
/** Event kinds a chat may hold before the agent acted; all by actor `user` (session: the header). */
const PRE_AGENT_KINDS = new Set(['user', 'meta', 'agent-loop.plugins'])
const ARG_KEYS = new Set(['const', 'enum', 'type', 'minimum', 'maximum', 'maxLength', 'pattern'])
const ARG_TYPES = new Set(['string', 'integer', 'number', 'boolean', 'array', 'object'])
const COMMIT_RE = /^(approved|any|branch [A-Za-z0-9._/*-]{1,100})$/

/** Deep equality of JSON values. */
const same = (a: unknown, b: unknown): boolean =>
  JSON.stringify(sorted(a)) === JSON.stringify(sorted(b))
/** The value with object keys sorted, so equal objects serialize alike. */
function sorted(v: unknown): unknown {
  if (Array.isArray(v)) {
    return v.map(sorted)
  }
  if (v && typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v as object)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([k, x]) => [k, sorted(x)]),
    )
  }
  return v
}

/**
 * Check an envelope's argument schema itself (propose time): unknown keywords are refused so a
 * typo cannot silently widen a rule.
 *
 * @returns a reason, or null when the schema is fine
 */
export function checkArgsEnvelope(s: unknown): string | null {
  if (!s || typeof s !== 'object' || Array.isArray(s)) {
    return 'envelope.args must be an object'
  }
  const o = s as Record<string, any>
  for (const k of Object.keys(o)) {
    if (!['properties', 'required', 'additionalProperties'].includes(k)) {
      return `envelope.args: unknown keyword "${k}"`
    }
  }
  if (o.additionalProperties !== undefined && typeof o.additionalProperties !== 'boolean') {
    return 'envelope.args.additionalProperties must be true or false'
  }
  if (
    o.required !== undefined &&
    !(Array.isArray(o.required) && o.required.every((x) => typeof x === 'string'))
  ) {
    return 'envelope.args.required must be a list of names'
  }
  for (const [name, r] of Object.entries(o.properties || {})) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) {
      return `envelope.args.properties.${name} must be an object`
    }
    for (const [k, v] of Object.entries(r as object)) {
      if (!ARG_KEYS.has(k)) {
        return `envelope.args.properties.${name}: unknown keyword "${k}"`
      }
      if (k === 'type' && !ARG_TYPES.has(v as string)) {
        return `envelope.args.properties.${name}.type is not a known type`
      }
      if (k === 'enum' && !Array.isArray(v)) {
        return `envelope.args.properties.${name}.enum must be a list`
      }
      if (k === 'pattern') {
        if (typeof v !== 'string' || v.length > 200) {
          return `envelope.args.properties.${name}.pattern must be a string of at most 200 characters`
        }
        try {
          new RegExp(`^(?:${v})$`)
        } catch {
          return `envelope.args.properties.${name}.pattern is not a valid expression`
        }
      }
    }
  }
  return null
}

/**
 * Do `args` fit the envelope's argument schema? Stricter than a tool's own schema: an argument
 * the schema does not list is refused unless `additionalProperties: true`.
 *
 * @returns a reason, or null when they fit
 */
export function matchArgs(schema: ArgsEnvelope, args: Record<string, unknown>): string | null {
  const props = schema.properties || {}
  for (const name of schema.required || []) {
    if (args[name] === undefined) {
      return `argument "${name}" is required by the envelope`
    }
  }
  for (const [name, value] of Object.entries(args)) {
    if (!Object.hasOwn(props, name)) {
      if (schema.additionalProperties === true) {
        continue
      }
      return `argument "${name}" is not allowed by the envelope`
    }
    const r = props[name]!
    if ('const' in r && !same(r.const, value)) {
      return `"${name}" must be ${JSON.stringify(r.const)}`
    }
    if (r.enum && !r.enum.some((x) => same(x, value))) {
      return `"${name}" must be one of ${JSON.stringify(r.enum)}`
    }
    const t = r.type
    const isObj = typeof value === 'object' && value !== null && !Array.isArray(value)
    const bad =
      (t === 'string' && typeof value !== 'string') ||
      (t === 'integer' && !Number.isInteger(value)) ||
      (t === 'number' && typeof value !== 'number') ||
      (t === 'boolean' && typeof value !== 'boolean') ||
      (t === 'array' && !Array.isArray(value)) ||
      (t === 'object' && !isObj)
    if (bad) {
      return `"${name}" must be of type ${t}`
    }
    if (typeof value === 'number') {
      if (r.minimum !== undefined && value < r.minimum) {
        return `"${name}" is below ${r.minimum}`
      }
      if (r.maximum !== undefined && value > r.maximum) {
        return `"${name}" is above ${r.maximum}`
      }
    }
    if (typeof value === 'string') {
      if (r.maxLength !== undefined && value.length > r.maxLength) {
        return `"${name}" is longer than ${r.maxLength}`
      }
      if (
        r.pattern !== undefined &&
        (value.length > 2000 || !new RegExp(`^(?:${r.pattern})$`).test(value))
      ) {
        return `"${name}" does not match ${r.pattern}`
      }
    }
  }
  return null
}

/** Why a chat can no longer take a mandate (it has agent activity), or null while it can. */
export function windowClosed(events: ReturnType<SessionLike['readAll']>): string | null {
  for (const e of events) {
    if (e.kind === 'session' || e.kind === 'mandate') {
      continue
    }
    if (!PRE_AGENT_KINDS.has(e.kind) || e.actor !== 'user') {
      return `the chat already has a "${e.kind}" event: a mandate can only be approved before the agent acts`
    }
  }
  return null
}

/** Run `fn` with a deadline; a throw, a rejection or a timeout rejects with a reason. */
async function within<T>(ms: number, what: string, fn: () => T | Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      Promise.resolve().then(fn),
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => rej(new Error(`${what} timed out after ${ms} ms`)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** What `cover` returns: the rule that covers the call, or why none does. */
export type Cover = { mandate: string; rule: string; cost: number } | { reason: string }

/** The store of mandates (one per kernel). */
export class Mandates {
  private d: Required<Pick<MandatesDeps, 'dir' | 'store' | 'tools'>> & MandatesDeps
  private items = new Map<string, Mandate>()
  private file: string

  /** Load the store from `<dir>/mandates.json`. */
  constructor(deps: MandatesDeps) {
    this.d = deps
    this.file = path.join(deps.dir, 'mandates.json')
    this.load()
  }

  /** Seconds since the epoch (tests set the clock). */
  private now(): number {
    return this.d.now ? this.d.now() : Date.now() / 1000
  }
  /** Longest wait for a tool's `check` or `pin`: its own `timeoutMs` (at most 30 s) or the default. */
  private timeoutFor(e: EnvelopeSpec | undefined): number {
    const own = Number(e?.timeoutMs)
    return Number.isFinite(own) && own > 0 ? Math.min(own, 30_000) : this.timeoutMs
  }
  /** Longest wait for a tool owner's check, pin or validate. */
  private get timeoutMs(): number {
    return this.d.checkTimeoutMs ?? 5000
  }

  /** Read the file; an unreadable one means no mandates (fail closed) and is kept aside. */
  private load(): void {
    let raw: string
    try {
      raw = fs.readFileSync(this.file, 'utf8')
    } catch {
      return
    }
    try {
      const j = JSON.parse(raw)
      if (j?.version !== FILE_VERSION || !Array.isArray(j.mandates)) {
        throw new Error('unknown file format')
      }
      for (const m of j.mandates) {
        this.items.set(m.id, m)
      }
    } catch (e) {
      // fail closed: no mandates (every call gets a card); keep the file for the user to look at
      this.d.log?.warn(
        `mandates.json unreadable (${(e as Error).message}); starting without mandates`,
      )
      try {
        fs.renameSync(this.file, `${this.file}.corrupt-${Date.now()}`)
      } catch {
        /* nothing to move */
      }
    }
  }

  /** Write the file atomically with mode 0600. */
  private save(): void {
    fs.mkdirSync(this.d.dir, { recursive: true, mode: 0o700 })
    const tmp = `${this.file}.${process.pid}.tmp`
    fs.writeFileSync(
      tmp,
      JSON.stringify({ version: FILE_VERSION, mandates: [...this.items.values()] }, null, 1),
      {
        mode: 0o600,
      },
    )
    fs.renameSync(tmp, this.file)
  }

  /** Append a kernel event to the mandate's chat (a deleted chat is not an error). */
  private emit(m: Mandate, kind: 'mandate' | 'mandate_use', payload: object, actor = 'user'): void {
    // every `mandate` event carries the state in force after it (the log alone says what applies)
    const state =
      kind === 'mandate'
        ? {
            status: m.status,
            title: m.title,
            expires: m.expires,
            commit: m.commit,
            rules: m.rules,
            ...(m.autopilot ? { autopilot: m.autopilot } : {}),
          }
        : {}
    try {
      // a copy: the log must not change when the mandate is narrowed later (rules, autopilot)
      this.d.store
        .open(m.session)
        ?.append(kind, structuredClone({ mandate: m.id, ...state, ...payload }), { actor })
    } catch (e) {
      this.d.log?.warn(`could not log ${kind} for ${m.id}: ${(e as Error).message}`)
    }
  }

  /** Move a mandate to expired / exhausted when it is due (and say so in the log). */
  private refresh(m: Mandate): Mandate {
    if (m.status !== 'active' && m.status !== 'proposed') {
      return m
    }
    if (this.now() >= m.expires) {
      m.status = 'expired'
    } else if (m.status === 'active' && this.spent(m)) {
      m.status = 'exhausted'
    } else {
      return m
    }
    this.save()
    this.emit(m, 'mandate', { action: m.status }, 'system')
    return m
  }
  /** Every rule is capped and used up (a mandate with an uncapped rule never runs out). */
  private spent(m: Mandate): boolean {
    return (
      m.rules.length > 0 &&
      m.rules.every((r) => r.maxCalls !== undefined && (m.used[r.id] || 0) >= r.maxCalls)
    )
  }

  /** One mandate by id (expired and spent ones move to their final status first). */
  get(id: string): Mandate | undefined {
    const m = this.items.get(id)
    return m && this.refresh(m)
  }

  /** Mandates, newest first; of one chat when `session` is given. */
  list(session?: string): Mandate[] {
    return [...this.items.values()]
      .filter((m) => !session || m.session === session)
      .map((m) => this.refresh(m))
      .sort((a, b) => b.created - a.created)
  }

  /** The proposed or active mandate of a chat, if any. */
  forSession(session: string): Mandate | undefined {
    return this.list(session).find((m) => m.status === 'proposed' || m.status === 'active')
  }

  /** The `mandate_use` events of a mandate, from its chat's log. */
  uses(id: string): Array<{ seq?: number; ts?: number; payload: any }> {
    const m = this.items.get(id)
    const s = m && this.d.store.open(m.session)
    return s
      ? (s.readAll() as any[]).filter((e) => e.kind === 'mandate_use' && e.payload?.mandate === id)
      : []
  }

  /** Forget the mandates of a deleted chat. */
  drop(session: string): void {
    let n = 0
    for (const [id, m] of this.items) {
      if (m.session === session) {
        this.items.delete(id)
        n++
      }
    }
    if (n) {
      this.save()
    }
  }

  /** Validate and normalize a draft; throws MandateError. */
  private async normalize(
    draft: MandateDraft,
  ): Promise<Pick<Mandate, 'title' | 'expires' | 'commit' | 'rules' | 'autopilot'>> {
    const now = this.now()
    const title = String(draft?.title ?? '')
      .trim()
      .slice(0, 120)
    if (!title) {
      throw new MandateError('a mandate needs a title')
    }
    const expires = Number(draft?.expires)
    if (!Number.isFinite(expires) || expires <= now) {
      throw new MandateError('expires must be a time in the future (seconds since the epoch)')
    }
    const span = this.d.maxSpanS ?? 14 * 86400
    if (expires > now + span) {
      throw new MandateError(`expires is more than ${Math.round(span / 86400)} days away`)
    }
    const commit = draft?.commit === undefined ? 'approved' : String(draft.commit)
    if (!COMMIT_RE.test(commit)) {
      throw new MandateError('commit must be "approved", "any" or "branch <glob>"')
    }
    if (!Array.isArray(draft?.rules) || !draft.rules.length || draft.rules.length > MAX_RULES) {
      throw new MandateError(`rules must be a list of 1 to ${MAX_RULES}`)
    }
    const rules: MandateRule[] = []
    for (const [i, r] of (draft.rules as any[]).entries()) {
      const tool = String(r?.tool ?? '')
      if (!TOOL_RE.test(tool)) {
        throw new MandateError(`rule ${i + 1}: tool must be one tool's exact name`)
      }
      const spec = this.d.tools.specs.get(tool)
      if (!spec) {
        throw new MandateError(`rule ${i + 1}: no tool named "${tool}" is registered`)
      }
      const maxCalls = r.maxCalls
      if (maxCalls !== undefined && !(Number.isInteger(maxCalls) && maxCalls >= 1)) {
        throw new MandateError(`rule ${i + 1}: maxCalls must be a whole number of at least 1`)
      }
      const envelope = r.envelope
      if (
        envelope !== undefined &&
        (typeof envelope !== 'object' || envelope === null || Array.isArray(envelope))
      ) {
        throw new MandateError(`rule ${i + 1}: envelope must be an object`)
      }
      if (JSON.stringify(envelope ?? null).length > MAX_ENVELOPE_BYTES) {
        throw new MandateError(`rule ${i + 1}: envelope is too large`)
      }
      if (envelope?.args !== undefined) {
        const bad = checkArgsEnvelope(envelope.args)
        if (bad) {
          throw new MandateError(`rule ${i + 1}: ${bad}`)
        }
      }
      if (!spec.envelope?.check && !envelope?.args) {
        throw new MandateError(
          `rule ${i + 1}: "${tool}" has no envelope checker, so the rule needs envelope.args (a schema that pins its arguments)`,
        )
      }
      if (spec.envelope?.validate) {
        let why: unknown
        try {
          why = await within(this.timeoutMs, `${tool} envelope.validate`, () =>
            spec.envelope!.validate!(envelope),
          )
        } catch (e) {
          throw new MandateError(`rule ${i + 1}: ${(e as Error).message}`)
        }
        if (why) {
          throw new MandateError(`rule ${i + 1}: ${String(why)}`)
        }
      }
      rules.push({
        id: `r${i + 1}`,
        tool,
        ...(maxCalls !== undefined ? { maxCalls } : {}),
        ...(envelope !== undefined ? { envelope } : {}),
      })
    }
    return { title, expires, commit, rules, ...autopilotOf(draft?.autopilot) }
  }

  /**
   * Propose a mandate for a chat. One proposed or active mandate per chat; only while the chat has
   * no agent activity. The caller decides who may call this (a human route, or a plugin in a chat
   * it created).
   *
   * @throws {MandateError}
   */
  async propose(
    session: string,
    draft: MandateDraft,
    by: { actor: string; plugin?: string } = { actor: 'user' },
  ): Promise<Mandate> {
    const s = this.d.store.open(session)
    if (!s) {
      throw new MandateError(`no such session "${session}"`, 404)
    }
    if (this.forSession(session)) {
      throw new MandateError(
        'this chat already has a mandate; start a new chat for another one',
        409,
      )
    }
    const closed = windowClosed(s.readAll())
    if (closed) {
      throw new MandateError(closed, 409)
    }
    const body = await this.normalize(draft)
    const m: Mandate = {
      id: `m_${crypto.randomBytes(8).toString('hex')}`,
      session,
      created: this.now(),
      status: 'proposed',
      used: {},
      pinned: {},
      ...body,
    }
    this.items.set(m.id, m)
    this.save()
    this.emit(
      m,
      'mandate',
      {
        action: 'proposed',
        title: m.title,
        expires: m.expires,
        commit: m.commit,
        rules: m.rules,
        ...(m.autopilot ? { autopilot: m.autopilot } : {}),
        ...(by.plugin ? { by: by.plugin } : {}),
      },
      by.actor,
    )
    return m
  }

  /** Narrowing edits: an earlier expiry, fewer calls, fewer rules. Anything else is refused. */
  private narrowing(m: Mandate, edit: Narrow): void {
    if (edit.expires !== undefined) {
      if (!Number.isFinite(edit.expires) || edit.expires >= m.expires) {
        throw new MandateError('expires can only move earlier', 409)
      }
      if (edit.expires <= this.now()) {
        throw new MandateError('expires must stay in the future (use revoke to end it now)', 409)
      }
    }
    for (const [rid, n] of Object.entries(edit.maxCalls || {})) {
      const r = m.rules.find((x) => x.id === rid)
      if (!r) {
        throw new MandateError(`no rule "${rid}"`, 404)
      }
      if (!Number.isInteger(n) || n < 0 || (r.maxCalls !== undefined && n >= r.maxCalls)) {
        throw new MandateError(
          `rule ${rid}: maxCalls can only go down (now ${r.maxCalls ?? 'unlimited'})`,
          409,
        )
      }
    }
    for (const rid of edit.remove || []) {
      if (!m.rules.some((x) => x.id === rid)) {
        throw new MandateError(`no rule "${rid}"`, 404)
      }
    }
    if (edit.autopilotRuns !== undefined) {
      const n = edit.autopilotRuns
      if (!m.autopilot) {
        throw new MandateError('this mandate has no autopilot to narrow', 409)
      }
      if (!Number.isInteger(n) || n < 0 || n >= m.autopilot.runs) {
        throw new MandateError(
          `autopilot runs can only go down (now ${m.autopilot.runs}; 0 turns it off)`,
          409,
        )
      }
    }
  }
  /** Apply edits `narrowing` already accepted. */
  private applyNarrow(m: Mandate, edit: Narrow): void {
    if (edit.expires !== undefined) {
      m.expires = edit.expires
    }
    for (const [rid, n] of Object.entries(edit.maxCalls || {})) {
      m.rules.find((x) => x.id === rid)!.maxCalls = n
    }
    for (const rid of edit.remove || []) {
      m.rules = m.rules.filter((x) => x.id !== rid)
      delete m.used[rid]
      delete m.pinned[rid]
    }
    if (edit.autopilotRuns !== undefined && m.autopilot) {
      if (edit.autopilotRuns === 0) {
        delete m.autopilot
      } else {
        m.autopilot.runs = edit.autopilotRuns
      }
    }
  }

  /**
   * Approve a proposed mandate (human route only), optionally narrowed in the same step. Fails
   * once the chat has agent activity. Tool owners' `pin` hooks run first; a failing one refuses
   * the approval (nothing is pinned silently).
   *
   * @throws {MandateError}
   */
  async approve(id: string, edit: Narrow = {}): Promise<Mandate> {
    const m = this.get(id)
    if (!m) {
      throw new MandateError('no such mandate', 404)
    }
    if (m.status !== 'proposed') {
      throw new MandateError(`this mandate is ${m.status}`, 409)
    }
    const s = this.d.store.open(m.session)
    if (!s) {
      throw new MandateError('its chat is gone', 404)
    }
    const closed = windowClosed(s.readAll())
    if (closed) {
      throw new MandateError(closed, 409)
    }
    this.narrowing(m, edit)
    const pinned: Record<string, unknown> = {}
    const gone = new Set(edit.remove || [])
    for (const r of m.rules) {
      const pin = this.d.tools.specs.get(r.tool)?.envelope?.pin
      if (pin && !gone.has(r.id)) {
        try {
          const spec = this.d.tools.specs.get(r.tool)?.envelope
          pinned[r.id] = await within(this.timeoutFor(spec), `${r.tool} envelope.pin`, () =>
            pin(r.envelope, { session: m.session, mandate: m.id, commit: m.commit }),
          )
        } catch (e) {
          throw new MandateError(
            `rule ${r.id}: could not pin its state: ${(e as Error).message}`,
            502,
          )
        }
      }
    }
    // the chat may have moved on while a pin was awaited
    const again = windowClosed(s.readAll())
    if (again || this.get(id)?.status !== 'proposed') {
      throw new MandateError(again || 'this mandate changed while it was being approved', 409)
    }
    this.applyNarrow(m, edit)
    if (!m.rules.length) {
      throw new MandateError('every rule was removed', 400)
    }
    m.pinned = pinned
    m.status = 'active'
    m.approvedBy = 'user'
    m.approvedAt = this.now()
    this.save()
    this.emit(m, 'mandate', {
      action: 'approved',
      title: m.title,
      expires: m.expires,
      commit: m.commit,
      rules: m.rules,
      ...(m.autopilot ? { autopilot: m.autopilot } : {}),
      pinned: m.pinned,
    })
    return m
  }

  /**
   * Narrow an active mandate: an earlier expiry, lower maxCalls, removed rules. Widening is
   * refused (start a new chat).
   *
   * @throws {MandateError}
   */
  narrow(id: string, edit: Narrow): Mandate {
    const m = this.get(id)
    if (!m) {
      throw new MandateError('no such mandate', 404)
    }
    if (m.status !== 'active') {
      throw new MandateError(`this mandate is ${m.status}`, 409)
    }
    this.narrowing(m, edit)
    this.applyNarrow(m, edit)
    if (!m.rules.length) {
      m.status = 'revoked'
    }
    this.save()
    this.emit(m, 'mandate', { action: m.status === 'revoked' ? 'revoked' : 'narrowed', ...edit })
    return m
  }

  /** End a proposed (reject) or active mandate now. */
  revoke(id: string, reason = ''): Mandate {
    const m = this.get(id)
    if (!m) {
      throw new MandateError('no such mandate', 404)
    }
    if (m.status !== 'proposed' && m.status !== 'active') {
      throw new MandateError(`this mandate is ${m.status}`, 409)
    }
    m.status = 'revoked'
    this.save()
    this.emit(m, 'mandate', { action: 'revoked', reason: String(reason).slice(0, 500) })
    return m
  }

  /**
   * Does an active mandate of this chat cover the call? Counts the use when it does (before the
   * tool runs, so concurrent calls cannot overshoot `maxCalls`). A throwing or slow checker, an
   * unknown tool or any doubt: not covered, with the reason.
   */
  async cover(
    session: string,
    call: { id: string; name: string; args?: Record<string, unknown> },
    spec: { envelope?: EnvelopeSpec } | undefined,
  ): Promise<Cover> {
    const first = this.forSession(session)
    if (!first || first.status !== 'active') {
      return { reason: 'no active mandate in this chat' }
    }
    const args = call.args ?? {}
    const why: string[] = []
    for (const rule of first.rules.filter((r) => r.tool === call.name)) {
      let cost = 1
      try {
        const generic = rule.envelope?.args
        if (generic) {
          const bad = matchArgs(generic, args)
          if (bad) {
            why.push(`${rule.id}: ${bad}`)
            continue
          }
        }
        const check = spec?.envelope?.check
        if (check) {
          const ctx: EnvelopeCtx = {
            session,
            tool: call.name,
            rule: rule.id,
            mandate: { id: first.id, commit: first.commit, approvedAt: first.approvedAt ?? 0 },
            pinned: first.pinned[rule.id],
          }
          const out: any = await within(
            this.timeoutFor(spec?.envelope),
            `${call.name} envelope.check`,
            () => check(rule.envelope, args, ctx),
          )
          if (out === true) {
            /* ok */
          } else if (out && typeof out === 'object' && out.ok === true) {
            const c = out.cost === undefined ? 1 : out.cost
            if (!Number.isInteger(c) || c < 1) {
              why.push(`${rule.id}: the checker returned a bad cost`)
              continue
            }
            cost = c
          } else {
            const reason = typeof out === 'string' ? out : out?.reason
            why.push(`${rule.id}: ${reason || 'the checker refused the call'}`)
            continue
          }
        } else if (!generic) {
          why.push(`${rule.id}: no checker and no argument schema`)
          continue
        }
      } catch (e) {
        why.push(`${rule.id}: ${(e as Error).message}`)
        continue
      }
      // the awaits above may have let time pass or another call use the budget: decide on fresh state
      const m = this.get(first.id)
      if (!m || m.status !== 'active' || !m.rules.some((r) => r.id === rule.id)) {
        return { reason: 'the mandate changed while the call was checked' }
      }
      const used = m.used[rule.id] || 0
      if (rule.maxCalls !== undefined && used + cost > rule.maxCalls) {
        why.push(`${rule.id}: ${used} of ${rule.maxCalls} calls used`)
        continue
      }
      m.used[rule.id] = used + cost
      this.save()
      this.refresh(m)
      return { mandate: m.id, rule: rule.id, cost }
    }
    return { reason: why.length ? why.join('; ') : `no rule of the mandate is for "${call.name}"` }
  }

  /** Log a covered call (the dispatcher calls this after `cover`). */
  logUse(
    session: string,
    use: {
      mandate: string
      rule: string
      cost: number
      call_id: string
      tool: string
      actor: string
    },
  ): void {
    const m = this.items.get(use.mandate)
    if (m && m.session === session) {
      this.emit(
        m,
        'mandate_use',
        { rule: use.rule, cost: use.cost, call_id: use.call_id, tool: use.tool, by: use.actor },
        'system',
      )
    }
  }
}

export interface Narrow {
  expires?: number
  maxCalls?: Record<string, number>
  remove?: string[]
  /** fewer autopilot runs (0 removes the autopilot) */
  autopilotRuns?: number
}

/**
 * The normalized `autopilot` of a draft (nothing when absent). `runs` has no default: the draft
 * must say how many runs the user is asked to allow.
 *
 * Example: autopilotOf({ runs: 6 }) // { autopilot: { runs: 6, maxStepsPerRun: 15 } }
 */
export function autopilotOf(a: unknown): { autopilot?: { runs: number; maxStepsPerRun: number } } {
  if (a === undefined || a === null) {
    return {}
  }
  const o = a as { runs?: unknown; maxStepsPerRun?: unknown }
  if (typeof a !== 'object' || Array.isArray(a)) {
    throw new MandateError('autopilot must be {runs, maxStepsPerRun?}')
  }
  const runs = Number(o.runs)
  if (!Number.isInteger(runs) || runs < 1 || runs > MAX_AUTOPILOT_RUNS) {
    throw new MandateError(`autopilot.runs must be a whole number from 1 to ${MAX_AUTOPILOT_RUNS}`)
  }
  const steps = o.maxStepsPerRun === undefined ? 15 : Number(o.maxStepsPerRun)
  if (!Number.isInteger(steps) || steps < 1 || steps > MAX_AUTOPILOT_STEPS) {
    throw new MandateError(
      `autopilot.maxStepsPerRun must be a whole number from 1 to ${MAX_AUTOPILOT_STEPS}`,
    )
  }
  return { autopilot: { runs, maxStepsPerRun: steps } }
}
