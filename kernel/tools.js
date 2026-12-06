/**
 * Tool registry and dispatcher. The dispatcher is the single choke point for everything an agent
 * (or any plugin) does: it logs the call, validates the arguments, runs the policy chain, enforces
 * approval for the APPROVE tier IN CODE, runs the tool, truncates big results into blobs and logs
 * the result.
 *
 * Example:
 *   tools.register({ name: 'echo', tier: 'READ', parameters: {...}, run: async (a) => a.text })
 *   const result = await tools.dispatch(sessionId, { id: 'c1', name: 'echo', args: { text: 'hi' } })
 *   // result = { call_id: 'c1', ok: true, content: 'hi', duration_ms: 1 }
 */
import { validateArgs } from './util.js'
import { describeError } from './errors.js'

/** Tool tiers: READ (safe), ACT (runs only if a policy allows it, else a human confirms), APPROVE (a human always confirms). */
export const Tier = { READ: 'READ', ACT: 'ACT', APPROVE: 'APPROVE' }
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const MAX_INLINE = 16_000 // chars of tool output that stay inline in the log / model context

/** Registry of tools and policies plus the dispatcher. One instance per kernel. */
/**
 * The error text a failed tool returns to the model and the log: message, cause chain, hint.
 *
 * @param {any} e
 * @param {object} spec  the tool spec (for its owner)
 * @returns {string}
 */
function toolFailure(e, spec) {
  const d = describeError(e)
  const causes = d.chain
    .slice(1)
    .map((c) => `\n  caused by: ${c.name}: ${c.message}${c.code ? ` [${c.code}]` : ''}`)
    .join('')
  return `Tool failed (${spec.owner}): ${d.chain[0]?.message ?? d.message}${causes}${d.hint ? `\n  hint: ${d.hint}` : ''}`
}

export class Tools {
  /**
   * @param {object} kernel  the owning kernel (used for the session store, blobs and events)
   */
  constructor(kernel) {
    this.k = kernel
    this.specs = new Map()
    this.policies = []
    this.pending = new Map() // `${session}:${callId}` -> { resolve, request }
  }

  /**
   * Register a tool.
   *
   * @param {{name: string, description?: string, parameters?: object, tier?: string,
   *   timeoutMs?: number, run: (args: object, ctx: object) => Promise<string | object>}} spec
   * @param {string} [owner]  plugin id
   * @returns {() => void} function that unregisters the tool
   * @throws {Error} on an invalid or duplicate name, a missing run() or a bad tier
   */
  register(spec, owner = 'kernel') {
    if (!spec || !NAME_RE.test(spec.name || '')) {
      throw new Error(`invalid tool name "${spec?.name}"`)
    }
    if (this.specs.has(spec.name)) {
      throw new Error(
        `tool "${spec.name}" is already registered by "${this.specs.get(spec.name).owner}"`,
      )
    }
    if (typeof spec.run !== 'function') {
      throw new Error(`tool "${spec.name}" has no run()`)
    }
    const tier = spec.tier || Tier.READ
    if (!Tier[tier]) {
      throw new Error(`tool "${spec.name}": tier must be READ, ACT or APPROVE`)
    }
    this.specs.set(spec.name, {
      description: '',
      parameters: { type: 'object', properties: {} },
      timeoutMs: 0,
      ...spec,
      tier,
      owner,
    })
    return () => this.specs.delete(spec.name)
  }
  /**
   * Look up a tool spec by name.
   *
   * @param {string} name
   * @returns {object | undefined}
   */
  get(name) {
    return this.specs.get(name)
  }
  /**
   * List tools without their run() functions (what the model and the UI see). Private tools
   * (`spec.private`: only their own plugin may dispatch them, e.g. the sandbox console's) are
   * left out unless `{all: true}`, so they never reach an agent's tool list.
   *
   * @param {{all?: boolean}} [opts]
   * @returns {{name: string, description: string, parameters: object, tier: string, owner: string}[]}
   */
  list({ all = false } = {}) {
    return [...this.specs.values()]
      .filter((spec) => all || !spec.private)
      .map(({ name, description, parameters, tier, owner }) => ({
        name,
        description,
        parameters,
        tier,
        owner,
      }))
  }
  /**
   * Add a policy to the chain. `check({session, call, spec, actor, settingsOf})` returns undefined
   * (no opinion), `{deny: reason}`, `{approve: reason}` (ask a human) or `{allow: reason}`.
   * `settingsOf(owner)` gives a plugin's effective settings; policies get no kernel object.
   * Precedence: deny > approve > allow. ACT runs without a human only if some policy says allow;
   * with no policy loaded (or none with an opinion) ACT waits for approval: it fails closed.
   *
   * @param {{id: string, check: Function}} p
   * @param {string} [owner]  plugin id
   */
  addPolicy(p, owner = 'kernel') {
    if (!p?.id || typeof p.check !== 'function') {
      throw new Error('policy needs {id, check()}')
    }
    this.policies.push({ ...p, owner })
  }

  /**
   * Resolve a pending approval (called by POST /approvals after it logged the event).
   *
   * @param {string} session
   * @param {string} callId
   * @param {{granted: boolean, by?: string, reason?: string, args?: object}} decision
   *   `args`: arguments edited by the approver (already validated by the caller)
   * @returns {boolean} false when nothing was waiting for that call
   */
  resolveApproval(session, callId, decision) {
    const p = this.pending.get(`${session}:${callId}`)
    if (!p) {
      return false
    }
    p.resolve(decision)
    return true
  }

  /**
   * Run one tool call end to end (log, validate, policies, approval, run, log the result).
   *
   * @param {string} sessionId
   * @param {{id: string, name: string, args?: object, argsError?: string, argsRaw?: string,
   *   unavailable?: string}} call  `unavailable`: refuse without running (e.g. the tool's plugin is
   *   off for this session); the reason is the result the model sees
   * @param {{actor?: string, signal?: AbortSignal, meta?: object, caller?: string}} [opts]
   *   `caller`: the plugin that dispatches (set by the kernel's per-plugin API, not overridable);
   *   private tools run only when it is their owner
   * @returns {Promise<object>} the payload of the logged tool_result event
   */
  async dispatch(sessionId, call, { actor = 'agent', signal, meta = {}, caller } = {}) {
    const k = this.k
    const s = k.store.open(sessionId)
    if (!s) {
      throw new Error(`no such session "${sessionId}"`)
    }
    const spec = this.specs.get(call.name)
    const started = Date.now()
    const tier = spec?.tier || null
    s.append(
      'tool_call',
      {
        // caller meta first: it cannot overwrite the call's own fields
        ...meta,
        call_id: call.id,
        name: call.name,
        args: call.argsError ? undefined : call.args,
        args_raw: call.argsError ? call.argsRaw : undefined,
        tier,
      },
      // origin: the plugin that dispatched the call (kernel-stamped, like k.log.append's), so its
      // reach into this session survives a restart (kernel.workedIn)
      { actor, ...(caller ? { origin: caller } : {}) },
    )

    /**
     * Build, log and return the tool_result payload (big outputs are stored as a blob).
     *
     * @param {{content?: string, isError?: boolean, aborted?: boolean, denied?: boolean, data?: any}} r
     * @returns {object}
     */
    const finish = (r) => {
      let content = String(r.content ?? '')
      let truncated = false
      let full_ref
      if (content.length > MAX_INLINE) {
        full_ref = k.blobs.put(content)
        content =
          content.slice(0, MAX_INLINE) +
          `\n…[truncated; ${r.content.length - MAX_INLINE} more characters stored]`
        truncated = true
      }
      const payload = {
        call_id: call.id,
        ok: !r.isError && !r.aborted,
        content,
        ...(r.data !== undefined ? { data: r.data } : {}),
        ...(r.aborted ? { aborted: true } : {}),
        ...(truncated ? { truncated, full_ref } : {}),
        ...(r.denied ? { denied: true } : {}),
        duration_ms: Date.now() - started,
      }
      s.append('tool_result', payload, { actor: 'system' })
      const log = k.log
      if (log) {
        const brief = {
          session: sessionId,
          call: call.id,
          tier: spec?.tier,
          ms: payload.duration_ms,
        }
        if (payload.ok) {
          log.debug(`tool ${call.name} ok`, brief)
        } else if (r.denied || r.aborted) {
          log.info(
            `tool ${call.name} ${r.denied ? 'denied' : 'cancelled'}: ${content.slice(0, 300)}`,
            brief,
          )
        } else {
          log.warn(`tool ${call.name} failed: ${content.slice(0, 500)}`, brief)
        }
      }
      return payload
    }

    if (call.argsError) {
      return finish({ isError: true, content: `Invalid tool arguments: ${call.argsError}` })
    }
    if (call.unavailable) {
      return finish({ isError: true, content: call.unavailable })
    }
    if (!spec) {
      return finish({ isError: true, content: `Unknown tool "${call.name}"` })
    }
    if (spec.private && (caller ?? actor) !== spec.owner) {
      // private tools are user-only entry points of their plugin (consoles): the agent, the
      // scheduler and other plugins cannot dispatch them, whatever the policies say
      return finish({
        isError: true,
        denied: true,
        content: `"${spec.name}" is private to plugin ${spec.owner}; only it can run this tool.`,
      })
    }
    let args = call.args
    const bad = validateArgs(spec.parameters, args)
    if (bad) {
      return finish({ isError: true, content: `Invalid arguments: ${bad}` })
    }
    if (signal?.aborted) {
      return finish({ aborted: true, content: 'Cancelled by the user.' })
    }

    // ---- policy chain (+ the non-negotiable APPROVE tier, + ACT fails closed)
    const tierReason = spec.tier === Tier.APPROVE ? `"${spec.name}" always needs approval` : null
    let approve = tierReason
    let allowed = false
    for (const p of this.policies) {
      let d
      k.markInvoked(p.owner, sessionId) // a policy may read the session it judges
      try {
        d = await p.check({
          session: sessionId,
          call: { id: call.id, name: call.name, args: call.args },
          spec,
          actor,
          // not the kernel (finding F): a policy reads a tool owner's settings, nothing else
          settingsOf: (owner) => k.settingsOf(owner),
        })
      } catch (e) {
        return finish({
          isError: true,
          content: `Policy "${p.id}" (plugin ${p.owner}) failed (${describeError(e).message}); refusing to run the tool.`,
          denied: true,
        })
      }
      if (d) {
        k.log.debug(`policy "${p.id}" on ${call.name}`, {
          session: sessionId,
          call: call.id,
          decision: d,
        })
      }
      if (d && d.deny) {
        return finish({
          isError: true,
          denied: true,
          content: `Denied by policy "${p.id}": ${d.deny}`,
        })
      }
      // the first policy reason wins; it also replaces the APPROVE tier's generic one (the call
      // still needs approval either way, the card just says more)
      if (d && d.approve && (!approve || approve === tierReason)) {
        approve = d.approve
      }
      if (d && d.allow) {
        allowed = true
      }
    }
    if (spec.tier === Tier.ACT && !approve && !allowed) {
      approve = `"${spec.name}" is an ACT tool and no policy allowed it`
    }

    k.log.debug(`tool ${call.name} gate`, {
      session: sessionId,
      call: call.id,
      actor,
      tier: spec.tier,
      allowed,
      approve: approve || null,
    })
    if (approve) {
      s.append(
        'approval_request',
        {
          call_id: call.id,
          tool: spec.name,
          owner: spec.owner,
          args: call.args,
          tier: spec.tier,
          reason: approve,
        },
        { actor: 'system' },
      )
      const decision = await new Promise((resolve) => {
        const key = `${sessionId}:${call.id}`
        /** Settle the approval: stop waiting and hand the decision to the dispatcher. */
        const done = (d) => {
          this.pending.delete(key)
          signal?.removeEventListener('abort', onAbort)
          resolve(d)
        }
        /** The run was cancelled while waiting: treat it as a system denial. */
        const onAbort = () => done({ granted: false, by: 'system', reason: 'cancelled' })
        this.pending.set(key, {
          resolve: done,
          // what GET /approvals shows (the modal for requests outside the open chat)
          request: {
            session: sessionId,
            call_id: call.id,
            tool: spec.name,
            owner: spec.owner,
            description: spec.description,
            tier: spec.tier,
            args: call.args,
            reason: approve,
            actor,
            ts: Date.now() / 1000,
          },
        })
        signal?.addEventListener('abort', onAbort, { once: true })
      })
      if (decision.by === 'system') {
        s.append(
          'approval',
          { call_id: call.id, granted: false, by: 'system', reason: decision.reason },
          { actor: 'system' },
        )
      }
      if (decision.granted && decision.args) {
        // the approver edited the arguments: re-check them, and let any policy still deny
        const bad2 = validateArgs(spec.parameters, decision.args)
        if (bad2) {
          return finish({ isError: true, content: `Invalid edited arguments: ${bad2}` })
        }
        for (const p of this.policies) {
          let d
          k.markInvoked(p.owner, sessionId)
          try {
            d = await p.check({
              session: sessionId,
              call: { id: call.id, name: call.name, args: decision.args },
              spec,
              actor,
              settingsOf: (owner) => k.settingsOf(owner),
            })
          } catch (e) {
            d = { deny: `policy failed (${describeError(e).message})` }
          }
          if (d && d.deny) {
            return finish({
              isError: true,
              denied: true,
              content: `Edited arguments denied by policy "${p.id}": ${d.deny}`,
            })
          }
        }
        args = decision.args
      }
      if (!decision.granted) {
        return finish({
          isError: true,
          denied: true,
          aborted: decision.reason === 'cancelled',
          content:
            decision.reason === 'cancelled'
              ? 'Cancelled by the user.'
              : `The user denied this tool call${decision.reason ? `: ${decision.reason}` : '.'}`,
        })
      }
    }

    // ---- run
    const ac = new AbortController()
    /** Forward the caller's abort signal to the tool's own controller. */
    const onAbort = () => ac.abort()
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = spec.timeoutMs ? setTimeout(() => ac.abort(), spec.timeoutMs) : null
    const ctx = {
      session: sessionId,
      callId: call.id,
      signal: ac.signal,
      actor,
      /** Report progress to the UI (ephemeral, not logged). */
      emit: (o) => k.emit(sessionId, 'progress', { call_id: call.id, ...o }),
    }
    // the tool's plugin may now read and write this session (kernel.sessionAccess)
    k.markInvoked(spec.owner, sessionId)
    try {
      const out = (await spec.run(args, ctx)) || {}
      return finish(typeof out === 'string' ? { content: out } : out)
    } catch (e) {
      return finish(
        ac.signal.aborted
          ? { aborted: true, content: 'Cancelled by the user.' }
          : { isError: true, content: toolFailure(e, spec) },
      )
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }
}
