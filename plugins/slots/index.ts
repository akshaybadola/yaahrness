/**
 * slots plugin: service "slots" (sdk/services.ts SlotsService), limits on concurrent things of a
 * kind, such as running sandboxes (docs/MANAGED_MODE.md). Locally it keeps the limits itself
 * (`limits: {sandbox: N}` in its config; no limit when unset, so one user sees no change). A
 * holder that already has a slot of a kind gets the same lease back. Leases live in memory: a
 * kernel that stops holds none.
 *
 * Behind the multi-user gateway (`gateway.socket` and `gateway.token` in the generated config) it
 * forwards every call to the gateway, which enforces the user's limit and the machine's cap and
 * frees the user's slots when the kernel stops. If the gateway does not answer, acquire fails.
 *
 * Example:
 *   const slots = k.services.get('slots')
 *   await slots.acquire('sandbox', 's1', { label: 'Probing BERT' })   // {ok: true, lease}
 *   await slots.acquire('sandbox', 's2')   // {ok: false, busy: [{holder: 's1', label}], limit: 1, scope: 'user'}
 *   await slots.release(lease)
 */
import crypto from 'node:crypto'
import http from 'node:http'
import type { PluginApi } from '../../sdk/types.ts'
import type { SlotLease, SlotsService } from '../../sdk/services.ts'

/** plugins.config.slots */
interface Config {
  limits?: Record<string, unknown>
  /** the multi-user gateway's internal socket and this user's slot token (generated config) */
  gateway?: { socket?: string; token?: string }
}

/** How long the gateway may take to answer. */
const GATEWAY_TIMEOUT_MS = 5000

/**
 * POST a slots call to the gateway's internal socket.
 *
 * @throws {Error} when the gateway does not answer or refuses the token
 */
export function gatewayCall(
  socket: string,
  token: string,
  op: string,
  body: object,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body)
    const req = http.request(
      {
        socketPath: socket,
        method: 'POST',
        path: `/slots/${op}`,
        headers: { host: 'localhost', 'content-type': 'application/json', 'x-slot-token': token },
      },
      (res) => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', (d: string) => {
          text += d
        })
        res.on('end', () => {
          if (res.statusCode !== 200) {
            reject(
              new Error(`slots: the gateway answered ${res.statusCode}: ${text.slice(0, 200)}`),
            )
            return
          }
          try {
            resolve(JSON.parse(text))
          } catch {
            reject(new Error('slots: the gateway sent no JSON'))
          }
        })
      },
    )
    req.setTimeout(GATEWAY_TIMEOUT_MS, () =>
      req.destroy(new Error('slots: the gateway did not answer')),
    )
    req.on('error', (e) => reject(new Error(`slots: the gateway is not reachable (${e.message})`)))
    req.end(data)
  })
}

/** The service backed by the gateway (the same contract; its answers are passed through). */
function remoteSlots(socket: string, token: string): SlotsService {
  return {
    /** Ask the gateway for a slot. */
    acquire: (kind, holder, opts = {}) =>
      gatewayCall(socket, token, 'acquire', { kind, holder, label: opts.label }) as ReturnType<
        SlotsService['acquire']
      >,
    /** Give a slot back to the gateway. */
    release: async (lease) => {
      await gatewayCall(socket, token, 'release', { lease })
    },
    /** This user's slots, from the gateway. */
    list: (kind) => gatewayCall(socket, token, 'list', { kind }) as Promise<SlotLease[]>,
  }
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
    const gw = cfg.gateway
    if (gw?.socket && gw.token) {
      k.logger.info(`slots: limits kept by the gateway (${gw.socket})`)
      k.services.provide('slots', remoteSlots(gw.socket, gw.token))
      return
    }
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
