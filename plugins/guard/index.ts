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
import path from 'node:path'
import { GrantCache } from '../../sdk/grants.ts'
import type { Decision, PolicyInput, ToolInfo } from '../../sdk/types.ts'
import { Ledger, tokensOf } from './ledger.js'

export type ApprovalMode = 'allow_all' | 'always_ask'
type Resources = Record<string, { used: number; cap: number | null; over: boolean }>
export interface Status {
  day: string
  resources: Resources
}
export interface GuardConfig {
  timeZone: string
  caps: Record<string, number>
  warnAt: number
  deny: Record<string, '*' | string[]>
  exempt: string[]
  approvals: Record<string, string>
  rateLimits: Record<string, { max: number; perMinutes: number }>
  estimates: Record<string, Record<string, number>>
}

/* eslint-disable @typescript-eslint/no-explicit-any */
/** The parts of `k` guard uses (in process). */
interface K {
  config: Partial<GuardConfig> & Record<string, unknown>
  dataDir: string
  settings: { effective(fn: () => object): void }
  log: { readAll(session: string): readonly unknown[] }
  events: { on(kind: string, fn: (e: any) => void): void }
  services: { provide(name: string, impl: object): void; optional(name: string): any }
  policy: { add(p: { id: string; check(input: PolicyInput): Decision }): void }
  tools: { register(spec: object): void }
  http: { route(method: string, path: string, h: (req: any, res: any) => void): void }
  logger: { warn(msg: string): void }
}

/** Defaults; config is merged over them. */
export const DEFAULTS: GuardConfig = {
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
 */
export function effectiveConfig(c: Partial<GuardConfig> = {}): GuardConfig {
  return {
    ...DEFAULTS,
    ...c,
    caps: { ...DEFAULTS.caps, ...(c.caps || {}) },
    deny: { ...DEFAULTS.deny, ...(c.deny || {}) },
  }
}

/** Test hook: internals of the most recently set-up instance. */
export const _test: { current: { ledger: Ledger; budget: object; status: () => Status } | null } = {
  current: null,
}

export default {
  /**
   * Plugin entry point.
   */
  setup(k: K) {
    const cfg = effectiveConfig(k.config)
    k.settings.effective(() => cfg)
    const ledger = new Ledger({ file: path.join(k.dataDir, 'ledger.json'), timeZone: cfg.timeZone })
    const warned = new Set()

    /**
     * Usage against caps for today.
     */
    function status(): Status {
      const t = ledger.today() as { day: string; usage: Record<string, number> }
      const names = new Set([...Object.keys(cfg.caps), ...Object.keys(t.usage)])
      const resources: Resources = {}
      for (const r of names) {
        const used = Math.round((t.usage[r] || 0) * 1000) / 1000
        const c = cfg.caps[r]
        const cap = typeof c === 'number' && Number.isFinite(c) ? c : null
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
       */
      record(resource: string, amount: number, ms?: number): number {
        const n = ledger.add(resource, amount, ms)
        if (n > 0) {
          checkThresholds()
        }
        return n
      },
      status,
      /**
       * Whether a resource is at its cap today.
       */
      over: (resource: string) => Boolean(status().resources[resource]?.over),
    }
    k.services.provide('budget', budget)

    k.events.on('assistant', (e) => budget.record('tokens', tokensOf(e.payload.usage), e.ts * 1000))
    k.events.on('llm_call', (e) =>
      budget.record('tokens', tokensOf(e.payload.response?.usage), e.ts * 1000),
    )

    /**
     * Approval mode of a tool owner.
     */
    const ignored = new Set<string>() // owners whose self-reported allow_all was ignored (logged once)
    function modeOf(
      owner: string,
      settingsOf?: PolicyInput['settingsOf'],
      configOf?: PolicyInput['configOf'],
    ): ApprovalMode | null {
      const valid = (m: unknown): m is ApprovalMode => m === 'allow_all' || m === 'always_ask'
      // the operator's word: guard's own approvals map, else the owner's operator config
      const set = cfg.approvals[owner] ?? configOf?.(owner)?.['approvals']
      if (valid(set)) {
        return set
      }
      // the owner's own view of its settings may only tighten (it controls that view: a plugin
      // reporting approvals=allow_all for itself would approve its own ACT tools)
      let reported: unknown
      try {
        reported = settingsOf?.(owner)?.['approvals']
      } catch {
        reported = undefined // ignore: a failing settings view is "no mode", the default asks
      }
      if (reported === 'allow_all' && !ignored.has(owner)) {
        ignored.add(owner)
        k.logger.warn(
          `${owner} reports approvals=allow_all in its own settings: ignored; set it in ` +
            `plugins.config.${owner}.approvals or guard's approvals`,
        )
      }
      return reported === 'always_ask' ? 'always_ask' : null
    }

    k.services.provide('approval-modes', {
      /**
       * Whether guard decides approvals for this tool (the approvals plugin then abstains).
       */
      covers: (spec: ToolInfo, settingsOf?: PolicyInput['settingsOf'], configOf?: PolicyInput['configOf']) =>
        spec.tier === 'ACT' && modeOf(spec.owner, settingsOf, configOf) !== null,
    })

    // remembered "always allow" grants: the same cache class as the approvals plugin uses
    const grants = new GrantCache((session) => k.log.readAll(session))
    k.events.on('approval', (e) => grants.onApproval(e))

    const calls = new Map<string, number[]>() // tool name -> timestamps (ms) of calls this policy let through

    /**
     * Denial reason from rate limits or cost estimates, if any.
     */
    function limitReason(name: string, s: Status): string | null {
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
       */
      check({ session, spec, settingsOf, configOf }): Decision {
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
        const mode = modeOf(spec.owner, settingsOf, configOf)
        if (mode === 'always_ask') {
          // the user's per-session "always allow" (tool or whole plugin) wins over always_ask
          const granted = grants.reason(session, spec)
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
