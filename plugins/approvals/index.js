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
export default {
  /**
   * Plugin entry point: registers the policy and tracks "always allow" approvals.
   *
   * @param {object} k  kernel API object
   */
  setup(k) {
    k.settings.effective(() => ({ alwaysAllow: [], ...k.config }))
    const always = new Map() // session -> Set(tool names), rebuilt lazily from the log

    /**
     * Tools the user chose to always allow in a session (rebuilt lazily from the log).
     *
     * @param {string} session
     * @returns {Set<string>}
     */
    const allowed = (session) => {
      let set = always.get(session)
      if (!set) {
        set = new Set()
        for (const e of k.log.readAll(session)) {
          if (e.kind === 'approval' && e.payload.granted && e.payload.remember && e.payload.tool) {
            set.add(e.payload.tool)
          }
        }
        always.set(session, set)
      }
      return set
    }
    k.events.on('approval', (e) => {
      if (e.payload.granted && e.payload.remember && e.payload.tool) {
        allowed(e.session).add(e.payload.tool)
      }
    })

    k.policy.add({
      id: 'approvals',
      /**
       * Policy check: ACT tools need approval unless the mode is "auto" or the tool was allowed.
       *
       * @returns {undefined | {allow: string} | {approve: string}}
       */
      check({ session, spec, kernel }) {
        if (spec.tier !== 'ACT') {
          return undefined
        } // READ: always runs; APPROVE: the kernel forces approval regardless of policies
        // a provider of "approval-modes" (the guard plugin) decides for the tools it covers
        if (k.services.optional('approval-modes')?.covers(spec, kernel)) {
          return undefined
        }
        const mode = k.log.latest(session, 'user')?.payload.settings?.tools || 'off'
        if (mode === 'auto') {
          return { allow: 'tools mode is auto' }
        }
        if ((k.config?.alwaysAllow || []).includes(spec.name)) {
          return { allow: `"${spec.name}" is always allowed (approvals config)` }
        }
        if (allowed(session).has(spec.name)) {
          return { allow: `"${spec.name}" is always allowed in this session` }
        }
        return { approve: `"${spec.name}" runs code in the sandbox` }
      },
    })
  },
}
