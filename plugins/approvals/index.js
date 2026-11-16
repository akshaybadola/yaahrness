// Policy plugin. Mode comes from the settings recorded on the session's latest `user` event
// ({settings:{tools:'off'|'ask'|'auto'}}); "always allow" comes from `approval` events with remember:true.
// Both are log events, so the decision is reproducible from the log alone.
export default {
  setup(k) {
    const always = new Map() // session -> Set(tool names), rebuilt lazily from the log

    const allowed = (session) => {
      let set = always.get(session)
      if (!set) {
        set = new Set()
        for (const e of k.log.readAll(session)) if (e.kind === 'approval' && e.payload.granted && e.payload.remember && e.payload.tool) set.add(e.payload.tool)
        always.set(session, set)
      }
      return set
    }
    k.events.on('approval', (e) => {
      if (e.payload.granted && e.payload.remember && e.payload.tool) allowed(e.session).add(e.payload.tool)
    })

    k.policy.add({
      id: 'approvals',
      check({ session, spec }) {
        if (spec.tier !== 'ACT') return 'allow' // READ: always; APPROVE: the kernel forces approval regardless of policies
        const mode = k.log.latest(session, 'user')?.payload.settings?.tools || 'off'
        if (mode === 'auto' || allowed(session).has(spec.name)) return 'allow'
        return { approve: `"${spec.name}" runs code in the sandbox` }
      },
    })
  },
}
