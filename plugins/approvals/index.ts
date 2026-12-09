/**
 * approvals plugin: a policy deciding whether ACT-tier tools run without asking.
 *
 * The mode comes from the settings recorded on the session's latest `user` event
 * ({settings:{tools:'off'|'ask'|'auto'}}); "always allow" comes from `approval` events with
 * remember:true. Both are log events, so every decision is reproducible from the log alone.
 *
 * Tools covered by an "approval-modes" service (the guard plugin's per-plugin allow_all /
 * always_ask modes) are left to that service: this policy abstains for them.
 *
 * Example:
 *   tools = 'auto'             -> ACT tools run immediately
 *   tools = 'ask'              -> the dispatcher pauses and logs an `approval_request`
 *   POST /api/approvals/<call> {"session":"s1","granted":true,"remember":true}   // allow from now on
 */
import { GrantCache } from '../../sdk/grants.ts'
import type { Decision, PolicyInput, ToolInfo } from '../../sdk/types.ts'

interface ApprovalModes {
  covers(spec: ToolInfo, settingsOf: PolicyInput['settingsOf'], configOf?: PolicyInput['configOf']): boolean
}

/** The parts of `k` this plugin uses (all in process). */
interface K {
  config: { alwaysAllow?: unknown }
  settings: { effective(fn: () => object): void }
  log: {
    readAll(session: string): readonly unknown[]
    latest(session: string, kind: string): { actor?: string; payload?: { settings?: { tools?: unknown } } } | null
  }
  events: { on(kind: string, fn: (e: { session?: unknown }) => void): void }
  services: { optional(name: string): ApprovalModes | undefined }
  policy: { add(p: { id: string; check(input: PolicyInput): Decision }): void }
}

export default {
  /** Plugin entry point: registers the policy and tracks "always allow" approvals. */
  setup(k: K) {
    k.settings.effective(() => ({ alwaysAllow: [], ...k.config }))
    /** ACT tools the operator allows everywhere (read per call: the config is the source). */
    const alwaysAllow = (): string[] =>
      Array.isArray(k.config?.alwaysAllow) ? k.config.alwaysAllow.map(String) : []
    // only grants the kernel wrote (the user's answer, or k.approvals.grant), never a plugin's;
    // guard uses the same cache class, so both policies agree on what was granted
    const grants = new GrantCache((s) => k.log.readAll(s))
    k.events.on('approval', (e) => grants.onApproval(e))

    k.policy.add({
      id: 'approvals',
      /** ACT tools need approval unless the mode is "auto" or the tool was allowed. */
      check({ session, spec, settingsOf, configOf }): Decision {
        if (spec.tier !== 'ACT') {
          return undefined
        } // READ: always runs; APPROVE: the kernel forces approval regardless of policies
        // a provider of "approval-modes" (the guard plugin) decides for the tools it covers
        if (k.services.optional('approval-modes')?.covers(spec, settingsOf, configOf)) {
          return undefined
        }
        // the chat's tools mode, from the latest user message (only an actor-"user" event counts)
        const last = k.log.latest(session, 'user')
        const mode = (last?.actor === 'user' && last.payload?.settings?.tools) || 'off'
        if (mode === 'auto') {
          return { allow: 'tools mode is auto' }
        }
        if (alwaysAllow().includes(spec.name)) {
          return { allow: `"${spec.name}" is always allowed (approvals config)` }
        }
        const granted = grants.reason(session, spec)
        if (granted) {
          return { allow: granted }
        }
        return { approve: `"${spec.name}" runs code in the sandbox` }
      },
    })
  },
}
