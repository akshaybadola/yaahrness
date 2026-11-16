// Tool registry + dispatcher. The dispatcher is the single choke point for everything an agent
// (or any plugin) does: it logs the call, validates args, runs the policy chain, enforces
// approval for the APPROVE tier IN CODE, runs the tool, truncates/blobs big results, logs the result.
import { validateArgs } from './util.js'

export const Tier = { READ: 'READ', ACT: 'ACT', APPROVE: 'APPROVE' }
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const MAX_INLINE = 16_000 // chars of tool output that stay inline in the log / model context

export class Tools {
  constructor(kernel) {
    this.k = kernel
    this.specs = new Map()
    this.policies = []
    this.pending = new Map() // `${session}:${callId}` -> { resolve }
  }

  register(spec, owner = 'kernel') {
    if (!spec || !NAME_RE.test(spec.name || '')) throw new Error(`invalid tool name "${spec?.name}"`)
    if (this.specs.has(spec.name)) throw new Error(`tool "${spec.name}" is already registered by "${this.specs.get(spec.name).owner}"`)
    if (typeof spec.run !== 'function') throw new Error(`tool "${spec.name}" has no run()`)
    const tier = spec.tier || Tier.READ
    if (!Tier[tier]) throw new Error(`tool "${spec.name}": tier must be READ, ACT or APPROVE`)
    this.specs.set(spec.name, {
      description: '', parameters: { type: 'object', properties: {} }, timeoutMs: 0, ...spec, tier, owner,
    })
    return () => this.specs.delete(spec.name)
  }
  get(name) { return this.specs.get(name) }
  list() {
    return [...this.specs.values()].map(({ name, description, parameters, tier, owner }) => ({ name, description, parameters, tier, owner }))
  }
  addPolicy(p, owner = 'kernel') {
    if (!p?.id || typeof p.check !== 'function') throw new Error('policy needs {id, check()}')
    this.policies.push({ ...p, owner })
  }

  // Resolve a pending approval (called by the kernel's POST /approvals route, after it logged the event).
  resolveApproval(session, callId, decision) {
    const p = this.pending.get(`${session}:${callId}`)
    if (!p) return false
    p.resolve(decision)
    return true
  }

  // call: { id, name, args, argsError? }   opts: { actor, signal, meta }
  async dispatch(sessionId, call, { actor = 'agent', signal, meta = {} } = {}) {
    const k = this.k
    const s = k.store.open(sessionId)
    if (!s) throw new Error(`no such session "${sessionId}"`)
    const spec = this.specs.get(call.name)
    const started = Date.now()
    const tier = spec?.tier || null
    s.append('tool_call', { call_id: call.id, name: call.name, args: call.argsError ? undefined : call.args, args_raw: call.argsError ? call.argsRaw : undefined, tier, ...meta }, { actor })

    const finish = (r) => {
      let content = String(r.content ?? '')
      let truncated = false, full_ref
      if (content.length > MAX_INLINE) {
        full_ref = k.blobs.put(content)
        content = content.slice(0, MAX_INLINE) + `\n…[truncated; ${r.content.length - MAX_INLINE} more characters stored]`
        truncated = true
      }
      const payload = {
        call_id: call.id, ok: !r.isError && !r.aborted, content,
        ...(r.data !== undefined ? { data: r.data } : {}),
        ...(r.aborted ? { aborted: true } : {}),
        ...(truncated ? { truncated, full_ref } : {}),
        ...(r.denied ? { denied: true } : {}),
        duration_ms: Date.now() - started,
      }
      s.append('tool_result', payload, { actor: 'system' })
      return payload
    }

    if (call.argsError) return finish({ isError: true, content: `Invalid tool arguments: ${call.argsError}` })
    if (!spec) return finish({ isError: true, content: `Unknown tool "${call.name}"` })
    const bad = validateArgs(spec.parameters, call.args)
    if (bad) return finish({ isError: true, content: `Invalid arguments: ${bad}` })
    if (signal?.aborted) return finish({ aborted: true, content: 'Cancelled by the user.' })

    // ---- policy chain (+ the non-negotiable APPROVE tier)
    let approve = spec.tier === Tier.APPROVE ? `"${spec.name}" always needs approval` : null
    for (const p of this.policies) {
      let d
      try { d = await p.check({ session: sessionId, call: { id: call.id, name: call.name, args: call.args }, spec, actor, kernel: k }) }
      catch (e) { return finish({ isError: true, content: `Policy "${p.id}" failed (${e.message}); refusing to run the tool.`, denied: true }) }
      if (d && d.deny) return finish({ isError: true, denied: true, content: `Denied by policy "${p.id}": ${d.deny}` })
      if (d && d.approve && !approve) approve = d.approve
    }

    if (approve) {
      s.append('approval_request', { call_id: call.id, tool: spec.name, args: call.args, tier: spec.tier, reason: approve }, { actor: 'system' })
      const decision = await new Promise((resolve) => {
        const key = `${sessionId}:${call.id}`
        const onAbort = () => done({ granted: false, by: 'system', reason: 'cancelled' })
        const done = (d) => { this.pending.delete(key); signal?.removeEventListener('abort', onAbort); resolve(d) }
        this.pending.set(key, { resolve: done })
        signal?.addEventListener('abort', onAbort, { once: true })
      })
      if (decision.by === 'system') s.append('approval', { call_id: call.id, granted: false, by: 'system', reason: decision.reason }, { actor: 'system' })
      if (!decision.granted) {
        return finish({ isError: true, denied: true, aborted: decision.reason === 'cancelled', content: decision.reason === 'cancelled' ? 'Cancelled by the user.' : `The user denied this tool call${decision.reason ? `: ${decision.reason}` : '.'}` })
      }
    }

    // ---- run
    const ac = new AbortController()
    const onAbort = () => ac.abort()
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = spec.timeoutMs ? setTimeout(() => ac.abort(), spec.timeoutMs) : null
    const ctx = {
      session: sessionId, callId: call.id, signal: ac.signal, actor,
      emit: (o) => k.emit(sessionId, 'progress', { call_id: call.id, ...o }),
      kernel: k.api(`tool:${spec.name}`),
    }
    try {
      const out = (await spec.run(call.args, ctx)) || {}
      return finish(typeof out === 'string' ? { content: out } : out)
    } catch (e) {
      return finish(ac.signal.aborted ? { aborted: true, content: 'Cancelled by the user.' } : { isError: true, content: `Tool failed: ${e.message}` })
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }
}
