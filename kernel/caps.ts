/**
 * Plugin capabilities: what a plugin declares it may use (`capabilities` in plugin.json), checks of
 * every `k` call against that declaration, and a per-plugin record of what was used and denied.
 *
 * Declaration (every key optional; lists take globs: "*", "trainer.*", "trainer_*"):
 *   "capabilities": {
 *     "events":   {"append": ["train-ops.*"], "subscribe": ["trainer.event"], "emit": [], "user": [],
 *                  "actor": ["agent"]},
 *     "approvals": {"grant": ["sandbox_console_*"]},
 *     "sessions": ["read", "create", "fork", "all"],
 *     "inspect":  ["tools", "context", "ephemeral"],
 *     "tools":    {"register": ["train_ops_*"], "dispatch": ["trainer_retry_run"]},
 *     "policy": false, "context": true, "http": {"routes": true, "root": false}, "assets": true,
 *     "contribute": ["ui.renderer"], "lifecycle": ["session.deleted"],
 *     "secrets": ["TELEGRAM_BOT_TOKEN"], "net": ["api.telegram.org", "127.0.0.1:8001"],
 *     "fs": {"read": [], "write": []}, "llm": false, "exec": false, "blobs": false
 *   }
 * `sessions`: a plugin reaches (reads, appends to, emits into, dispatches in, forks) only the
 * sessions it created and those it was pointed at in this run (a tool of it ran there, it was handed
 * an event of it, a signed-in request to its route named it); "all" reaches every session, outside
 * the kernel process only with the operator grant as well (kernel/index.js `sessionAccess`).
 * `inspect`: read kernel-wide state: "tools" (`tools.list`), "context" (`context.collect`/`list`:
 * every plugin's prompt blocks), "ephemeral" (`events.onEphemeral`: every session's live stream).
 * Services are not listed here: `requires` + `optional` are what a plugin may use, `provides` what
 * it may publish; what an out-of-process plugin may call on a service is the provider's
 * `serviceMethods` (kernel/remote.js `remoteService`). The legacy `permissions: ["llm", "http:root"]` still count as `llm` / `http.root`.
 *
 * Kernel config: `"capabilities": {"undeclared": "deny"|"warn"|"allow", "mode": "enforce"|"warn"}`.
 * A plugin without a `capabilities` block follows `undeclared`: "deny" (default) fails its load
 * (kernel/plugins.js; an empty block `{}` declares "nothing"), "warn" allows every use and reports
 * it, "allow" allows silently. A declared plugin is checked with `mode` (default "enforce":
 * undeclared use throws).
 *
 * Sensitive uses go through `strict()` instead, which ignores `undeclared` and `mode`: acting as
 * another actor (`events.actor`), writing the kinds policies trust (`user`, `assistant`,
 * `tool_call`, `tool_result`, `llm_call`) and granting approvals (`approvals.grant`). They need an
 * explicit entry, and a plugin that does not run in-process needs it from the operator
 * (`plugins.grants.<id>` in the kernel config): its own manifest is not enough.
 *
 * Example:
 *   const caps = new Capabilities({ mode: 'enforce' })
 *   caps.gate('notify', manifest, 'events.append', 'notify.question')  // ok or throws
 *   caps.report('notify', manifest)  // {declared, used, denied, unused}
 */
import fs from 'node:fs'
import { serviceNames } from './deps.ts'

/** Capability names and how their value is matched: a glob list, a boolean, or a word list. */
export const CAPS = Object.freeze({
  'events.append': 'list',
  'events.subscribe': 'list',
  'events.emit': 'list',
  'events.user': 'list',
  'events.actor': 'list',
  'approvals.grant': 'list',
  sessions: 'list',
  inspect: 'list',
  'tools.register': 'list',
  'tools.dispatch': 'list',
  policy: 'bool',
  context: 'bool',
  'http.routes': 'bool',
  'http.root': 'bool',
  assets: 'bool',
  contribute: 'list',
  lifecycle: 'list',
  secrets: 'list',
  net: 'list',
  'fs.read': 'list',
  'fs.write': 'list',
  llm: 'bool',
  exec: 'bool',
  blobs: 'bool',
  'services.use': 'list',
  'services.provide': 'list',
} as const)

/** A capability name (key of CAPS). */
export type Cap = keyof typeof CAPS
/** A declared value: a glob/word list, a boolean, or null (nothing declared). */
export type Declared = string[] | boolean | null

/** The parts of a plugin manifest the capability checks read (as loaded from plugin.json). */
export interface CapManifest {
  capabilities?: Record<string, unknown> | undefined
  /** legacy: ["llm", "http:root"] */
  permissions?: string[] | undefined
  settings?: { env?: Array<{ key: string }> } | undefined
  /** raw operator grants (kernel config plugins.grants.<id>) */
  grants?: Record<string, unknown> | undefined
  requires?: unknown
  optional?: unknown
  provides?: unknown
}

export type Outcome = 'denied' | 'warned' | 'undeclared'
export interface Denial {
  cap: string
  value: string
  outcome: Outcome
  ts: number
}
interface UsageRecord {
  used: Map<string, Map<string, number>>
  denied: Denial[]
}
export type Undeclared = 'deny' | 'warn' | 'allow'
export type Mode = 'enforce' | 'warn'

/** Is `cap` a known capability name? */
export const isCap = (cap: string): cap is Cap => Object.hasOwn(CAPS, cap)

/** Unknown capability names are a programming error: throw rather than allow. */
function assertCap(cap: string): asserts cap is Cap {
  if (!isCap(cap)) {
    throw new Error(`unknown capability "${cap}"`)
  }
}

/**
 * Compile a glob ("*" matches any run of characters) into a RegExp.
 *
 * @param {string} g
 * @returns {RegExp}
 */
export function globRe(g: string): RegExp {
  const esc = String(g)
    .split('*')
    .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
  return new RegExp(`^${esc.join('.*')}$`)
}

/**
 * Does `value` match any glob in `list`?
 *
 * @param {string[]} list
 * @param {string} value
 * @returns {boolean}
 */
export const matchAny = (list: readonly string[] | null | undefined, value: unknown): boolean =>
  (list || []).some((g) => globRe(g).test(String(value)))

/**
 * The declared value of one capability, normalised from a manifest (null: nothing declared).
 *
 * @param {object} manifest
 * @param {string} cap  a key of CAPS
 * @returns {string[]|boolean|null}
 */
export function declared(manifest: CapManifest, cap: Cap | string): Declared {
  const perms = manifest.permissions || []
  if (cap === 'services.use') {
    const n = serviceNames(manifest)
    return [...n.requires, ...n.optional]
  }
  if (cap === 'services.provide') {
    return serviceNames(manifest).provides
  }
  const c = manifest.capabilities
  if (cap === 'llm' && perms.includes('llm')) {
    return true
  }
  if (cap === 'http.root' && perms.includes('http:root')) {
    return true
  }
  if (cap === 'secrets') {
    // a plugin may always read the variables it asks the user to set (settings.env)
    const own = (manifest.settings?.env || []).map((f) => f.key)
    if (!c) {
      return own.length ? own : null
    }
    const secrets = Array.isArray(c['secrets']) ? c['secrets'].map(String) : []
    return [...new Set([...secrets, ...own])]
  }
  if (!c) {
    return null
  }
  const v = cap
    .split('.')
    .reduce<unknown>(
      (o, key) =>
        o == null || typeof o !== 'object' ? undefined : (o as Record<string, unknown>)[key],
      c,
    )
  if (isCap(cap) && CAPS[cap] === 'bool') {
    return Boolean(v)
  }
  return Array.isArray(v) ? v.map(String) : []
}

/**
 * Merge operator grants (kernel config `plugins.grants.<id>`, same shape as `capabilities`) into a
 * declaration: lists are united, booleans or-ed. Returns a new object.
 *
 * Example: mergeCaps({net: ['api.x.com']}, {net: ['127.0.0.1']})  // {net: ['api.x.com', '127.0.0.1']}
 *
 * @param {object|undefined} base
 * @param {object|undefined} grant
 * @returns {object|undefined}
 */
type CapTree = Record<string, unknown>
export function mergeCaps(
  base: CapTree | undefined,
  grant: CapTree | undefined,
): CapTree | undefined {
  if (!grant) {
    return base
  }
  const out: CapTree = { ...(base || {}) }
  for (const [key, v] of Object.entries(grant)) {
    if (Array.isArray(v)) {
      out[key] = [...new Set([...(Array.isArray(out[key]) ? out[key] : []), ...v])]
    } else if (v && typeof v === 'object') {
      const cur = out[key]
      out[key] = mergeCaps(cur && typeof cur === 'object' ? (cur as CapTree) : {}, v as CapTree)
    } else {
      out[key] = Boolean(out[key]) || Boolean(v)
    }
  }
  return out
}

/** Normalised view of a manifest's whole declaration (for GET /plugins/:id/capabilities). */
export function declaration(manifest: CapManifest): Partial<Record<Cap, string[] | true>> {
  const out: Partial<Record<Cap, string[] | true>> = {}
  for (const cap of Object.keys(CAPS) as Cap[]) {
    const v = declared(manifest, cap)
    if (v !== null && v !== false && !(Array.isArray(v) && !v.length)) {
      out[cap] = v as string[] | true
    }
  }
  return out
}

/** The per-plugin capability checker and usage record. */
export class Capabilities {
  readonly undeclared: Undeclared
  readonly mode: Mode
  readonly log: (line: string) => void
  readonly records = new Map<string, UsageRecord>()

  /**
   * @param {{undeclared?: 'warn'|'allow'|'deny', mode?: 'enforce'|'warn'}} [cfg]
   * @param {(line: string) => void} [log]
   * @throws {Error} on an unknown `undeclared` or `mode` value (a typo must not loosen the checks)
   */
  constructor(
    cfg: { undeclared?: string; mode?: string } = {},
    log: (line: string) => void = () => {},
  ) {
    // config comes from a file: check the strings, a typo must not loosen the checks
    const undeclared = cfg.undeclared || 'deny'
    const mode = cfg.mode || 'enforce'
    if (undeclared !== 'deny' && undeclared !== 'warn' && undeclared !== 'allow') {
      throw new Error(`capabilities.undeclared: "${undeclared}" is not deny, warn or allow`)
    }
    if (mode !== 'enforce' && mode !== 'warn') {
      throw new Error(`capabilities.mode: "${mode}" is not enforce or warn`)
    }
    this.undeclared = undeclared
    this.mode = mode
    this.log = log
  }

  /**
   * Check a sensitive use (see the header): an explicit entry is required whatever `undeclared` and
   * `mode` say; `literal` refuses globs; a plugin outside the kernel process (`inproc` false) also
   * needs the entry in its operator grants (`manifest.grants`). Records the use; throws when denied.
   *
   * @param {string} id
   * @param {object} manifest  (operator grants merged into `capabilities`, raw ones in `grants`)
   * @param {string} cap
   * @param {string} value
   * @param {{inproc?: boolean, literal?: boolean}} [opts]
   * @throws {Error}
   */
  strict(
    id: string,
    manifest: CapManifest,
    cap: string,
    value: string,
    { inproc = true, literal = true }: { inproc?: boolean; literal?: boolean } = {},
  ): void {
    assertCap(cap)
    const r = this.rec(id)
    /** Does a declared list admit the value (literally, or as a glob)? A boolean never does. */
    const hit = (list: Declared): boolean => {
      const l = Array.isArray(list) ? list : []
      return literal ? l.includes(String(value)) : matchAny(l, value)
    }
    const declaredOk = hit(declared(manifest, cap))
    const grantedOk = hit(declared({ capabilities: manifest.grants || {} }, cap))
    const per = r.used.get(cap) || new Map()
    per.set(String(value), (per.get(String(value)) || 0) + 1)
    r.used.set(cap, per)
    if (declaredOk && (inproc || grantedOk)) {
      return
    }
    this.note(r, cap, value, 'denied')
    const how = literal ? 'listed literally' : 'listed'
    const msg = !declaredOk
      ? `capability "${cap}" (${value}) must be ${how} in the capabilities of ${id}`
      : `capability "${cap}" (${value}) of ${id} needs an operator grant (kernel config plugins.grants.${id}): it does not run in-process`
    this.log(msg)
    throw new Error(msg)
  }

  /** Usage record of a plugin (created on first use). */
  rec(id: string): UsageRecord {
    let r = this.records.get(id)
    if (!r) {
      r = { used: new Map(), denied: [] }
      this.records.set(id, r)
    }
    return r
  }

  /**
   * Is the use allowed by the declaration (ignoring mode)?
   *
   * @param {object} manifest
   * @param {string} cap
   * @param {string} [value]
   * @returns {boolean|null}  null: the plugin declares no capabilities
   */
  allows(manifest: CapManifest, cap: string, value?: string): boolean | null {
    assertCap(cap)
    if (!manifest.capabilities && !(cap === 'llm' || cap === 'http.root')) {
      return null
    }
    const d = declared(manifest, cap)
    if (CAPS[cap] === 'bool') {
      return d === true
    }
    const list = Array.isArray(d) ? d : []
    if (cap === 'net') {
      // "host:port" entries: the host part decides here; the egress proxy checks the port
      return matchAny(
        list.map((e) =>
          e.replace(/^\[([^\]]+)\](:(\d+|\*))?$/, '$1').replace(/^([^:]+):(\d+|\*)$/, '$1'),
        ),
        value ?? '',
      )
    }
    return matchAny(list, value ?? '')
  }

  /**
   * Check one use and record it. Throws when the use is not declared and the policy denies it.
   *
   * @param {string} id  plugin id
   * @param {object} manifest
   * @param {string} cap  a key of CAPS
   * @param {string} [value]  the thing used (event kind, tool name, env name, host...)
   * @throws {Error} `capability "<cap>" (<value>) not declared by <id>`
   */
  gate(id: string, manifest: CapManifest, cap: string, value: string = ''): void {
    assertCap(cap)
    const r = this.rec(id)
    const dump = process.env['HARNESS_CAPS_DUMP']
    if (dump) {
      // development aid: record every use to draft a plugin's declaration (scripts/caps-draft.mjs)
      fs.appendFileSync(dump, JSON.stringify({ id, cap, value }) + '\n')
    }
    const ok = this.allows(manifest, cap, value)
    let deny = false
    if (ok === null) {
      deny = this.undeclared === 'deny'
      if (this.undeclared === 'warn') {
        this.note(r, `${cap}`, value, 'undeclared')
      }
    } else if (!ok) {
      deny = this.mode === 'enforce'
      this.note(r, cap, value, deny ? 'denied' : 'warned')
      if (!deny) {
        this.log(`capability "${cap}" (${value}) not declared by ${id} (mode warn)`)
      }
    }
    const per = r.used.get(cap) || new Map()
    per.set(String(value), (per.get(String(value)) || 0) + 1)
    r.used.set(cap, per)
    if (deny) {
      const legacy = cap === 'llm' ? 'llm' : cap === 'http.root' ? 'http:root' : undefined
      const hint = legacy ? ` (needs permission "${legacy}" in plugin.json)` : ''
      const msg = `capability "${cap}"${value ? ` (${value})` : ''} not declared by ${id}${hint}`
      this.log(msg)
      throw new Error(msg)
    }
  }

  /** Remember a denial or warning (newest 50 per plugin). */
  note(r: UsageRecord, cap: string, value: unknown, outcome: Outcome): void {
    if (outcome === 'undeclared' && r.denied.some((d) => d.cap === cap && d.value === value)) {
      return
    }
    r.denied.push({ cap, value: String(value), outcome, ts: Date.now() })
    if (r.denied.length > 50) {
      r.denied.shift()
    }
  }

  /**
   * Declared vs used for one plugin.
   *
   * @param {string} id
   * @param {object} manifest
   * @returns {{declared: object|null, used: object, denied: object[], unused: object, policy: string}}
   */
  report(id: string, manifest: CapManifest) {
    const r = this.rec(id)
    const used: Record<string, Record<string, number>> = {}
    for (const [cap, per] of r.used) {
      used[cap] = Object.fromEntries(per)
    }
    const decl = manifest.capabilities || manifest.permissions ? declaration(manifest) : null
    const unused: Record<string, string[] | true> = {}
    for (const [cap, v] of Object.entries(decl || {}) as Array<[string, string[] | true]>) {
      if (cap.startsWith('services.')) {
        continue
      }
      const seen = r.used.get(cap)
      if (Array.isArray(v)) {
        const left = v.filter((g) => ![...(seen?.keys() || [])].some((u) => globRe(g).test(u)))
        if (left.length) {
          unused[cap] = left
        }
      } else if (v === true && !seen) {
        unused[cap] = true
      }
    }
    return {
      declared: decl,
      used,
      denied: r.denied,
      unused,
      policy: manifest.capabilities ? this.mode : `undeclared:${this.undeclared}`,
      grants: manifest.grants || null,
    }
  }
}
