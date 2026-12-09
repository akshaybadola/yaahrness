/**
 * guard plugin: daily budgets and per-plugin approval modes, enforced as a dispatcher policy.
 *
 * Budgets: `caps` maps a resource to a daily limit (`{"tokens": 50000000, "vm_hours": 240}`).
 * Tokens are recorded here from `assistant` and `llm_call` usage; any plugin records other
 * resources with the `budget` service. When a resource is at its cap, the tools listed for it in
 * `deny` are refused; the list `"*"` means every tool except `exempt`. Notifications go out at
 * `warnAt` and 100% once per resource per day (through the `notify` service, if present).
 *
 * Approval modes: for an ACT tool, the owning plugin's mode is `approvals[owner]` from this
 * plugin's config, else the `approvals` key of the owner's effective config. `allow_all` allows,
 * `always_ask` asks. The `approval-modes` service lets the approvals plugin abstain for those
 * tools. APPROVE tools always ask (kernel rule); budget denials apply in every mode.
 *
 * Rate limits: `rateLimits` maps a tool to `{max, perMinutes}` (calls across all sessions).
 * Cost estimates: `estimates` maps a tool to `{resource: amount}`; a call is denied when today's
 * usage plus its estimate would pass the resource's cap (e.g. a launch estimated at 2 VM hours).
 *
 * Example:
 *   const budget = k.services.get('budget')
 *   budget.record('vm_hours', 0.5)
 *   budget.status()   // { day, resources: { tokens: {used, cap, over}, vm_hours: {...} } }
 *   budget.over('vm_hours')   // false
 */
import { isTrustedGrant } from '../../kernel/log.js'
import path from 'node:path'
import { Ledger, tokensOf } from './ledger.js'

/** Defaults; config is merged over them. */
export const DEFAULTS = {
  timeZone: 'Asia/Kolkata',
  caps: { tokens: 50_000_000, vm_hours: 240 },
  warnAt: 0.8,
  deny: {
    tokens: '*',
    vm_hours: [
      'trainer_vm_start',
      'trainer_train',
      'trainer_launch_run',
      'trainer_sweep',
      'trainer_retry_run',
      'trainer_extend_ttl',
      'trainer_prepare_data',
      'trainer_eval',
    ],
  },
  exempt: [
    'notify',
    'guard_status',
    'trainer_status',
    'trainer_vm_status',
    'trainer_kill',
    'trainer_vm_stop',
    'trainer_vm_stop_force',
  ],
  approvals: {},
  rateLimits: {
    trainer_launch_run: { max: 6, perMinutes: 60 },
    trainer_train: { max: 6, perMinutes: 60 },
  },
  estimates: {},
}

/**
 * Effective configuration: defaults with `k.config` merged over them.
 *
 * @param {object} [c]
 * @returns {object}
 */
export function effectiveConfig(c = {}) {
  return {
    ...DEFAULTS,
    ...c,
    caps: { ...DEFAULTS.caps, ...(c.caps || {}) },
    deny: { ...DEFAULTS.deny, ...(c.deny || {}) },
  }
}

/** Test hook: internals of the most recently set-up instance. */
export const _test = { current: null }

export default {
  /**
   * Plugin entry point.
   *
   * @param {object} k  kernel API object
   */
  setup(k) {
    const cfg = effectiveConfig(k.config)
    k.settings.effective(() => cfg)
    const ledger = new Ledger({ file: path.join(k.dataDir, 'ledger.json'), timeZone: cfg.timeZone })
    const warned = new Set()

    /**
     * Usage against caps for today.
     *
     * @returns {{day: string, resources: Record<string, {used: number, cap: number|null,
     *   over: boolean}>}}
     */
    function status() {
      const t = ledger.today()
      const names = new Set([...Object.keys(cfg.caps), ...Object.keys(t.usage)])
      const resources = {}
      for (const r of names) {
        const used = Math.round((t.usage[r] || 0) * 1000) / 1000
        const cap = Number.isFinite(cfg.caps[r]) ? cfg.caps[r] : null
        resources[r] = { used, cap, over: cap !== null && used >= cap }
      }
      return { day: t.day, resources }
    }

    /** Notify once per day per resource at warnAt and at 100%. */
    function checkThresholds() {
      const notify = k.services.optional('notify')
      const s = status()
      for (const [r, v] of Object.entries(s.resources)) {
        if (!v.cap) {
          continue
        }
        const level = v.used >= v.cap ? 'critical' : v.used >= v.cap * cfg.warnAt ? 'warn' : null
        const key = `${s.day}|${r}|${level}`
        if (level && !warned.has(key)) {
          warned.add(key)
          notify?.send({
            level,
            title: `budget ${r} at ${Math.round((v.used / v.cap) * 100)}%`,
            text: `${r}: ${v.used} of ${v.cap} today (${s.day})`,
            data: { budget: s },
          })
        }
      }
    }

    const budget = {
      /**
       * Record usage of a resource.
       *
       * @param {string} resource
       * @param {number} amount
       * @param {number} [ms]  when (default now)
       * @returns {number} amount added
       */
      record(resource, amount, ms) {
        const n = ledger.add(resource, amount, ms)
        if (n > 0) {
          checkThresholds()
        }
        return n
      },
      status,
      /**
       * Whether a resource is at its cap today.
       *
       * @param {string} resource
       * @returns {boolean}
       */
      over: (resource) => Boolean(status().resources[resource]?.over),
    }
    k.services.provide('budget', budget)

    k.events.on('assistant', (e) => budget.record('tokens', tokensOf(e.payload.usage), e.ts * 1000))
    k.events.on('llm_call', (e) =>
      budget.record('tokens', tokensOf(e.payload.response?.usage), e.ts * 1000),
    )

    /**
     * Approval mode of a tool owner.
     *
     * @param {string} owner
     * @param {(owner: string) => any} [settingsOf]  a plugin's effective settings (policy argument)
     * @returns {'allow_all' | 'always_ask' | null}
     */
    function modeOf(owner, settingsOf) {
      let mode = cfg.approvals[owner]
      if (!mode) {
        try {
          mode = settingsOf?.(owner)?.approvals
        } catch {
          mode = undefined
        }
      }
      return mode === 'allow_all' || mode === 'always_ask' ? mode : null
    }

    k.services.provide('approval-modes', {
      /**
       * Whether guard decides approvals for this tool (the approvals plugin then abstains).
       *
       * @param {{owner?: string, tier: string}} spec
       * @param {(owner: string) => any} [settingsOf]
       * @returns {boolean}
       */
      covers: (spec, settingsOf) => spec.tier === 'ACT' && modeOf(spec.owner, settingsOf) !== null,
    })

    const grants = new Map() // session -> {tools, plugins} remembered in `approval` events

    /**
     * Record one remembered approval (same rule as the approvals plugin: kernel-written only).
     *
     * @param {{tools: Set<string>, plugins: Set<string>}} g
     * @param {object} e  approval event
     */
    const addGrant = (g, e) => {
      const p = e.payload
      if (isTrustedGrant(e)) {
        if (p.plugin) {
          g.plugins.add(p.plugin)
        } else if (p.tool) {
          g.tools.add(p.tool)
        }
      }
    }

    /**
     * Why the user's per-session "always allow" (one tool or a whole plugin) covers a tool, or null.
     *
     * @param {string} session
     * @param {{name: string, owner?: string}} spec
     * @returns {string | null}
     */
    function grantReason(session, spec) {
      let g = grants.get(session)
      if (!g) {
        g = { tools: new Set(), plugins: new Set() }
        for (const e of k.log.readAll(session)) {
          if (e.kind === 'approval') {
            addGrant(g, e)
          }
        }
        grants.set(session, g)
      }
      if (spec.owner && g.plugins.has(spec.owner)) {
        return `all "${spec.owner}" tools are allowed in this session`
      }
      return g.tools.has(spec.name) ? `"${spec.name}" is always allowed in this session` : null
    }
    k.events.on('approval', (e) => {
      if (grants.has(e.session)) {
        addGrant(grants.get(e.session), e)
      }
    })

    const calls = new Map() // tool name -> timestamps (ms) of calls this policy let through

    /**
     * Denial reason from rate limits or cost estimates, if any.
     *
     * @param {string} name  tool name
     * @param {object} s  status()
     * @returns {string | null}
     */
    function limitReason(name, s) {
      const rl = cfg.rateLimits[name]
      if (rl) {
        const since = Date.now() - rl.perMinutes * 60_000
        const recent = (calls.get(name) || []).filter((t) => t >= since)
        calls.set(name, recent)
        if (recent.length >= rl.max) {
          return `rate limit: ${name} at most ${rl.max} per ${rl.perMinutes} min`
        }
      }
      for (const [r, amount] of Object.entries(cfg.estimates[name] || {})) {
        const v = s.resources[r]
        if (v?.cap != null && v.used + amount > v.cap) {
          return `estimated ${r} ${amount} would pass today's cap (${v.used}/${v.cap})`
        }
      }
      return null
    }

    k.policy.add({
      id: 'guard',
      /**
       * Budget denials first, then the owner's approval mode for ACT tools.
       *
       * @returns {undefined | {deny: string} | {allow: string} | {approve: string}}
       */
      check({ session, spec, settingsOf }) {
        const s = status()
        for (const [r, v] of Object.entries(s.resources)) {
          const list = cfg.deny[r]
          if (!v.over || !list) {
            continue
          }
          const hit = list === '*' ? !cfg.exempt.includes(spec.name) : list.includes(spec.name)
          if (hit) {
            return { deny: `daily ${r} budget used (${v.used}/${v.cap})` }
          }
        }
        const limited = limitReason(spec.name, s)
        if (limited) {
          return { deny: limited }
        }
        if (cfg.rateLimits[spec.name]) {
          calls.set(spec.name, [...(calls.get(spec.name) || []), Date.now()])
        }
        if (spec.tier !== 'ACT') {
          return undefined
        }
        const mode = modeOf(spec.owner, settingsOf)
        if (mode === 'always_ask') {
          // the user's per-session "always allow" (tool or whole plugin) wins over always_ask
          const granted = grantReason(session, spec)
          if (granted) {
            return { allow: granted }
          }
        }
        if (mode === 'allow_all') {
          return { allow: `${spec.owner}: approvals=allow_all` }
        }
        if (mode === 'always_ask') {
          return { approve: `${spec.owner}: approvals=always_ask` }
        }
        return undefined
      },
    })

    k.tools.register({
      name: 'guard_status',
      tier: 'READ',
      description: "Today's usage of each budgeted resource (tokens, VM hours...) against its cap.",
      parameters: { type: 'object', properties: {} },
      /** Run the guard_status tool. */
      run() {
        const s = {
          ...status(),
          approvals: cfg.approvals,
          rateLimits: cfg.rateLimits,
          estimates: cfg.estimates,
        }
        return { content: JSON.stringify(s, null, 1), data: s }
      },
    })
    k.http.route('GET', '/status', (req, res) => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ ...status(), approvals: cfg.approvals }))
    })

    _test.current = { ledger, budget, status }
  },
}
