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
import { isTrustedGrant } from '../../kernel/log.js'
export default {
  /**
   * Plugin entry point: registers the policy and tracks "always allow" approvals.
   *
   * @param {object} k  kernel API object
   */
  setup(k) {
    k.settings.effective(() => ({ alwaysAllow: [], ...k.config }))
    const always = new Map() // session -> {tools: Set, plugins: Set}, rebuilt lazily from the log

    /**
     * Record one remembered approval in a session's grant sets: only grants the kernel wrote (the
     * user's answer, or k.approvals.grant), never a plugin's (isTrustedGrant).
     *
     * @param {{tools: Set<string>, plugins: Set<string>}} g
     * @param {object} e  approval event
     */
    const addGrant = (g, e) => {
      if (!isTrustedGrant(e)) {
        return
      }
      const p = e.payload
      if (p.plugin) {
        g.plugins.add(p.plugin)
      } else if (p.tool) {
        g.tools.add(p.tool)
      }
    }

    /**
     * Tools and plugins the user chose to always allow in a session (rebuilt lazily from the log).
     *
     * @param {string} session
     * @returns {{tools: Set<string>, plugins: Set<string>}}
     */
    const grants = (session) => {
      let g = always.get(session)
      if (!g) {
        g = { tools: new Set(), plugins: new Set() }
        for (const e of k.log.readAll(session)) {
          if (e.kind === 'approval') {
            addGrant(g, e)
          }
        }
        always.set(session, g)
      }
      return g
    }
    k.events.on('approval', (e) => addGrant(grants(e.session), e))

    /**
     * Why an ACT tool is allowed in a session by a remembered grant, or null.
     *
     * @param {string} session
     * @param {{name: string, owner?: string}} spec
     * @returns {string | null}
     */
    const grantReason = (session, spec) => {
      const g = grants(session)
      if (spec.owner && g.plugins.has(spec.owner)) {
        return `all "${spec.owner}" tools are allowed in this session`
      }
      if (g.tools.has(spec.name)) {
        return `"${spec.name}" is always allowed in this session`
      }
      return null
    }
    // guard reads the same `approval` events for the plugins it covers (kept in sync by hand:
    // a service here would make approvals and guard depend on each other)

    k.policy.add({
      id: 'approvals',
      /**
       * Policy check: ACT tools need approval unless the mode is "auto" or the tool was allowed.
       *
       * @returns {undefined | {allow: string} | {approve: string}}
       */
      check({ session, spec, settingsOf }) {
        if (spec.tier !== 'ACT') {
          return undefined
        } // READ: always runs; APPROVE: the kernel forces approval regardless of policies
        // a provider of "approval-modes" (the guard plugin) decides for the tools it covers
        if (k.services.optional('approval-modes')?.covers(spec, settingsOf)) {
          return undefined
        }
        // the chat's tools mode, from the latest user message (only an actor-"user" event counts)
        const last = k.log.latest(session, 'user')
        const mode = (last?.actor === 'user' && last.payload.settings?.tools) || 'off'
        if (mode === 'auto') {
          return { allow: 'tools mode is auto' }
        }
        if ((k.config?.alwaysAllow || []).includes(spec.name)) {
          return { allow: `"${spec.name}" is always allowed (approvals config)` }
        }
        const granted = grantReason(session, spec)
        if (granted) {
          return { allow: granted }
        }
        return { approve: `"${spec.name}" runs code in the sandbox` }
      },
    })
  },
}
