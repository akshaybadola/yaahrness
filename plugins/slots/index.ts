/**
 * slots plugin: service "slots" (sdk/services.ts SlotsService), limits on concurrent things of a
 * kind, such as running sandboxes (docs/MULTIUSER.md). Phase 1 keeps the limits locally
 * (`limits: {sandbox: N}` in its config; no limit when unset, so one user sees no change). A
 * holder that already has a slot of a kind gets the same lease back. Leases live in memory: a
 * kernel that stops holds none.
 *
 * Example:
 *   const slots = k.services.get('slots')
 *   await slots.acquire('sandbox', 's1', { label: 'Probing BERT' })   // {ok: true, lease}
 *   await slots.acquire('sandbox', 's2')   // {ok: false, busy: [{holder: 's1', label}], limit: 1, scope: 'user'}
 *   await slots.release(lease)
 */
import crypto from 'node:crypto'
import type { PluginApi } from '../../sdk/types.ts'
import type { SlotLease, SlotsService } from '../../sdk/services.ts'

/** plugins.config.slots */
interface Config {
  limits?: Record<string, unknown>
}

/** The limit of a kind: a positive integer, or null (no limit). */
const limitOf = (cfg: Config, kind: string): number | null => {
  const v = cfg.limits?.[kind]
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 ? v : null
}

export default {
  /** Provide the slots service with the configured limits (applied live). */
  setup(k: PluginApi<Config>) {
    let cfg: Config = k.config || {}
    k.settings.onChange((c) => {
      cfg = c || {}
    })
    k.settings.effective(() => ({ limits: { ...(cfg.limits || {}) } }))
    const leases = new Map<string, SlotLease>()

    const slots: SlotsService = {
      /** Take a slot of `kind` for `holder` (the same lease when it holds one already). */
      acquire(kind: string, holder: string, opts: { label?: string | undefined } = {}) {
        for (const l of leases.values()) {
          if (l.kind === kind && l.holder === holder) {
            if (opts.label !== undefined) {
              l.label = opts.label
            }
            return { ok: true, lease: l.lease }
          }
        }
        const held = [...leases.values()].filter((l) => l.kind === kind)
        const limit = limitOf(cfg, kind)
        if (limit !== null && held.length >= limit) {
          return {
            ok: false,
            busy: held.map((l) => ({ holder: l.holder, ...(l.label ? { label: l.label } : {}) })),
            limit,
            scope: 'user',
          }
        }
        const lease = crypto.randomBytes(9).toString('base64url')
        leases.set(lease, {
          lease,
          kind,
          holder,
          ...(opts.label ? { label: opts.label } : {}),
          since: Date.now(),
        })
        return { ok: true, lease }
      },
      /** Give a slot back. */
      release(lease: string) {
        leases.delete(lease)
      },
      /** Slots held now. */
      list(kind?: string) {
        return [...leases.values()].filter((l) => !kind || l.kind === kind).map((l) => ({ ...l }))
      },
    }
    k.services.provide('slots', slots)
  },
}
