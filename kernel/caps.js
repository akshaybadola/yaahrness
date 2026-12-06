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
import { serviceNames } from './deps.js'

/** Capability names and how their value is matched: a glob list, a boolean, or a word list. */
export const CAPS = {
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
}

/**
 * Compile a glob ("*" matches any run of characters) into a RegExp.
 *
 * @param {string} g
 * @returns {RegExp}
 */
export function globRe(g) {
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
export const matchAny = (list, value) => (list || []).some((g) => globRe(g).test(String(value)))

/**
 * The declared value of one capability, normalised from a manifest (null: nothing declared).
 *
 * @param {object} manifest
 * @param {string} cap  a key of CAPS
 * @returns {string[]|boolean|null}
 */
export function declared(manifest, cap) {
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
    return [...new Set([...(c.secrets || []), ...own])]
  }
  if (!c) {
    return null
  }
  const v = cap.split('.').reduce((o, key) => (o == null ? o : o[key]), c)
  if (CAPS[cap] === 'bool') {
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
export function mergeCaps(base, grant) {
  if (!grant) {
    return base
  }
  const out = { ...(base || {}) }
  for (const [key, v] of Object.entries(grant)) {
    if (Array.isArray(v)) {
      out[key] = [...new Set([...(Array.isArray(out[key]) ? out[key] : []), ...v])]
    } else if (v && typeof v === 'object') {
      out[key] = mergeCaps(out[key] && typeof out[key] === 'object' ? out[key] : {}, v)
    } else {
      out[key] = Boolean(out[key]) || Boolean(v)
    }
  }
  return out
}

/** Normalised view of a manifest's whole declaration (for GET /plugins/:id/capabilities). */
export function declaration(manifest) {
  const out = {}
  for (const cap of Object.keys(CAPS)) {
    const v = declared(manifest, cap)
    if (v !== null && v !== false && !(Array.isArray(v) && !v.length)) {
      out[cap] = v
    }
  }
  return out
}

/** The per-plugin capability checker and usage record. */
export class Capabilities {
  /**
   * @param {{undeclared?: 'warn'|'allow'|'deny', mode?: 'enforce'|'warn'}} [cfg]
   * @param {(line: string) => void} [log]
   * @throws {Error} on an unknown `undeclared` or `mode` value (a typo must not loosen the checks)
   */
  constructor(cfg = {}, log = () => {}) {
    this.undeclared = cfg.undeclared || 'deny'
    this.mode = cfg.mode || 'enforce'
    if (!['deny', 'warn', 'allow'].includes(this.undeclared)) {
      throw new Error(`capabilities.undeclared: "${this.undeclared}" is not deny, warn or allow`)
    }
    if (!['enforce', 'warn'].includes(this.mode)) {
      throw new Error(`capabilities.mode: "${this.mode}" is not enforce or warn`)
    }
    this.log = log
    /** @type {Map<string, {used: Map<string, Map<string, number>>, denied: object[]}>} */
    this.records = new Map()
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
  strict(id, manifest, cap, value, { inproc = true, literal = true } = {}) {
    if (!CAPS[cap]) {
      throw new Error(`unknown capability "${cap}"`)
    }
    const r = this.rec(id)
    /** Does a declared list admit the value (literally, or as a glob)? */
    const hit = (list) =>
      literal ? (list || []).includes(String(value)) : matchAny(list || [], value)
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
  rec(id) {
    if (!this.records.has(id)) {
      this.records.set(id, { used: new Map(), denied: [] })
    }
    return this.records.get(id)
  }

  /**
   * Is the use allowed by the declaration (ignoring mode)?
   *
   * @param {object} manifest
   * @param {string} cap
   * @param {string} [value]
   * @returns {boolean|null}  null: the plugin declares no capabilities
   */
  allows(manifest, cap, value) {
    if (!manifest.capabilities && !(cap === 'llm' || cap === 'http.root')) {
      return null
    }
    const d = declared(manifest, cap)
    if (CAPS[cap] === 'bool') {
      return d === true
    }
    if (cap === 'net') {
      // "host:port" entries: the host part decides here; the egress proxy checks the port
      return matchAny(
        (d || []).map((e) =>
          e.replace(/^\[([^\]]+)\](:(\d+|\*))?$/, '$1').replace(/^([^:]+):(\d+|\*)$/, '$1'),
        ),
        value ?? '',
      )
    }
    return matchAny(d || [], value ?? '')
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
  gate(id, manifest, cap, value = '') {
    if (!CAPS[cap]) {
      throw new Error(`unknown capability "${cap}"`)
    }
    const r = this.rec(id)
    if (process.env.HARNESS_CAPS_DUMP) {
      // development aid: record every use to draft a plugin's declaration (scripts/caps-draft.mjs)
      fs.appendFileSync(process.env.HARNESS_CAPS_DUMP, JSON.stringify({ id, cap, value }) + '\n')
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
      const legacy = { llm: 'llm', 'http.root': 'http:root' }[cap]
      const hint = legacy ? ` (needs permission "${legacy}" in plugin.json)` : ''
      const msg = `capability "${cap}"${value ? ` (${value})` : ''} not declared by ${id}${hint}`
      this.log(msg)
      throw new Error(msg)
    }
  }

  /** Remember a denial or warning (newest 50 per plugin). */
  note(r, cap, value, outcome) {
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
  report(id, manifest) {
    const r = this.rec(id)
    const used = {}
    for (const [cap, per] of r.used) {
      used[cap] = Object.fromEntries(per)
    }
    const decl = manifest.capabilities || manifest.permissions ? declaration(manifest) : null
    const unused = {}
    for (const [cap, v] of Object.entries(decl || {})) {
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
