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
import { validateArgs } from './util.ts'
import { describeError } from './errors.ts'
import { ID_RE } from './toolsets.ts'
import type { EnvelopeSpec } from './mandates.ts'
import type {
  ApprovalDecision,
  Decision,
  DispatchResult,
  Policy,
  PolicyInput,
  Tier as TierName,
  ToolContext,
  ToolResult,
  ToolRun,
} from '../sdk/types.ts'

/** Tool tiers: READ (safe), ACT (runs only if a policy allows it, else a human confirms), APPROVE (a human always confirms). */
export const Tier = Object.freeze({ READ: 'READ', ACT: 'ACT', APPROVE: 'APPROVE' } as const)
/** Is `t` one of the tier names? */
const isTier = (t: unknown): t is TierName => t === 'READ' || t === 'ACT' || t === 'APPROVE'
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const MAX_INLINE = 16_000 // chars of tool output that stay inline in the log / model context

/** What `register` accepts (plugins send this; checked at run time). */
export interface ToolInput {
  name: string
  description?: string
  parameters?: Record<string, unknown>
  tier?: string
  timeoutMs?: number
  private?: boolean
  /** a slice of the owner's tools the model is shown or not (kernel/toolsets.ts); display only */
  toolset?: string
  /**
   * How a mandate may cover calls of this tool (kernel/mandates.ts `EnvelopeSpec`): `check`
   * accepts or refuses a call against a rule's envelope, `pin` snapshots state at approval,
   * `validate` refuses a malformed envelope. A tool without `check` is covered only by a rule
   * whose `envelope.args` schema pins its arguments.
   */
  envelope?: EnvelopeSpec
  run: ToolRun
  [k: string]: unknown
}

/** A registered tool: defaults filled in, tier checked, owner stamped by the kernel. */
export interface RegisteredTool extends ToolInput {
  description: string
  parameters: Record<string, unknown>
  tier: TierName
  timeoutMs: number
  owner: string
}

/** A policy in the chain, with the plugin that added it. */
export interface OwnedPolicy extends Policy {
  owner: string
}

/** A tool call as the dispatcher receives it (from the agent loop, a route or a plugin). */
export interface DispatchCall {
  id: string
  name: string
  args?: Record<string, unknown>
  /** the model's arguments did not parse: refuse with this message */
  argsError?: string
  argsRaw?: string
  /** refuse without running (e.g. the tool's plugin is off for this session) */
  unavailable?: string
}

export interface DispatchOpts {
  actor?: string
  signal?: AbortSignal | undefined
  meta?: Record<string, unknown> | undefined
  /** the dispatching plugin, kernel-stamped (private tools check it) */
  caller?: string | undefined
}

/** The payload of a logged `tool_result` event (what dispatch returns; sdk/types.ts). */
export type ToolResultPayload = DispatchResult

/** What GET /approvals shows for a call waiting on a human. */
export interface ApprovalRequest {
  session: string
  call_id: string
  tool: string
  owner: string
  description: string
  tier: TierName
  args: Record<string, unknown> | undefined
  reason: string
  actor: string
  ts: number
}

interface Pending {
  resolve(d: ApprovalDecision): void
  request: ApprovalRequest
}

interface SessionLog {
  append(kind: string, payload: object, opts?: { actor?: string; origin?: string }): unknown
}

interface KernelLogger {
  debug(msg: string, fields?: object): void
  info(msg: string, fields?: object): void
  warn(msg: string, fields?: object): void
}

/** The parts of the kernel the dispatcher uses (no wider access). */
export interface ToolsKernel {
  store: { open(id: string): SessionLog | null | undefined }
  blobs: { put(data: string): string }
  log: KernelLogger
  markInvoked(pluginId: string, session: string): void
  settingsOf(owner: string): Record<string, unknown> | undefined
  configOf(owner: string): Record<string, unknown> | undefined
  emit(session: string, type: string, data: unknown): void
  /** mandates (kernel/mandates.ts): consulted only when a human would be asked */
  mandates?: {
    cover(
      session: string,
      call: { id: string; name: string; args?: Record<string, unknown> },
      spec: RegisteredTool,
    ): Promise<{ mandate: string; rule: string; cost: number } | { reason: string }>
    logUse(
      session: string,
      use: {
        mandate: string
        rule: string
        cost: number
        call_id: string
        tool: string
        actor: string
      },
    ): void
  }
}

/**
 * The policy chain's verdict for one call. Pure apart from awaiting the policies; the dispatcher
 * acts on it. `deny` ends the call; `approve` is the reason a human must confirm (null: none).
 */
export type Verdict =
  | { kind: 'deny'; policy: OwnedPolicy; reason: string }
  | { kind: 'failed'; policy: OwnedPolicy; error: string }
  | { kind: 'pass'; approve: string | null; allowed: boolean }

/**
 * Run the policy chain. Precedence: deny > approve > allow; a throwing policy denies (fail
 * closed). APPROVE always needs approval; ACT needs it unless some policy allowed the call.
 */
export async function decide(
  policies: readonly OwnedPolicy[],
  input: PolicyInput,
  tier: TierName,
  onPolicy: (p: OwnedPolicy, d: Decision) => void = () => {},
): Promise<Verdict> {
  const tierReason = tier === Tier.APPROVE ? `"${input.spec.name}" always needs approval` : null
  let approve: string | null = tierReason
  let allowed = false
  for (const p of policies) {
    let d: Decision
    try {
      d = await p.check(input)
    } catch (e) {
      return { kind: 'failed', policy: p, error: describeError(e).message }
    }
    onPolicy(p, d)
    if (!d) {
      continue
    }
    if (d.deny) {
      return { kind: 'deny', policy: p, reason: d.deny }
    }
    // the first policy reason wins; it also replaces the APPROVE tier's generic one (the call
    // still needs approval either way, the card just says more)
    if (d.approve && (!approve || approve === tierReason)) {
      approve = d.approve
    }
    if (d.allow) {
      allowed = true
    }
  }
  if (tier === Tier.ACT && !approve && !allowed) {
    approve = `"${input.spec.name}" is an ACT tool and no policy allowed it`
  }
  return { kind: 'pass', approve, allowed }
}

/**
 * The error text a failed tool returns to the model and the log: message, cause chain, hint.
 */
function toolFailure(e: unknown, spec: RegisteredTool): string {
  const d = describeError(e)
  const chain = d.chain as Array<{ name?: string; message?: string; code?: string }>
  const causes = chain
    .slice(1)
    .map((c) => `\n  caused by: ${c.name}: ${c.message}${c.code ? ` [${c.code}]` : ''}`)
    .join('')
  return `Tool failed (${spec.owner}): ${chain[0]?.message ?? d.message}${causes}${d.hint ? `\n  hint: ${d.hint}` : ''}`
}

/** Registry of tools and policies plus the dispatcher. One instance per kernel. */
export class Tools {
  readonly k: ToolsKernel
  readonly specs = new Map<string, RegisteredTool>()
  /** reassigned by kernel/plugins.js when a plugin unloads */
  policies: OwnedPolicy[] = []
  /** `${session}:${callId}` -> waiting approval */
  readonly pending = new Map<string, Pending>()
  /** `${session}:${callId}` -> a tool running now (managed mode's busy report) */
  readonly running = new Map<string, { session: string; name: string; since: number }>()

  /**
   * @param kernel  the owning kernel (used for the session store, blobs and events)
   */
  constructor(kernel: ToolsKernel) {
    this.k = kernel
  }

  /**
   * Register a tool. Returns a function that unregisters it.
   *
   * @throws {Error} on an invalid or duplicate name, a missing run() or a bad tier
   */
  register(spec: ToolInput, owner: string = 'kernel'): () => void {
    if (!spec || !NAME_RE.test(spec.name || '')) {
      throw new Error(`invalid tool name "${spec?.name}"`)
    }
    const existing = this.specs.get(spec.name)
    if (existing) {
      throw new Error(`tool "${spec.name}" is already registered by "${existing.owner}"`)
    }
    if (typeof spec.run !== 'function') {
      throw new Error(`tool "${spec.name}" has no run()`)
    }
    const tier = spec.tier || Tier.READ
    if (!isTier(tier)) {
      throw new Error(`tool "${spec.name}": tier must be READ, ACT or APPROVE`)
    }
    if (
      spec.toolset !== undefined &&
      !(typeof spec.toolset === 'string' && ID_RE.test(spec.toolset))
    ) {
      throw new Error(`tool "${spec.name}": toolset must be lower case letters, digits and dashes`)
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

  /** Look up a tool spec by name. */
  get(name: string): RegisteredTool | undefined {
    return this.specs.get(name)
  }

  /**
   * List tools without their run() functions (what the model and the UI see). Private tools
   * (`spec.private`: only their own plugin may dispatch them, e.g. the sandbox console's) are
   * left out unless `{all: true}`, so they never reach an agent's tool list.
   */
  list({ all = false }: { all?: boolean } = {}) {
    return [...this.specs.values()]
      .filter((spec) => all || !spec.private)
      .map(({ name, description, parameters, tier, owner, toolset }) => ({
        name,
        description,
        parameters,
        tier,
        owner,
        ...(toolset ? { toolset } : {}),
      }))
  }

  /**
   * Add a policy to the chain. `check({session, call, spec, actor, settingsOf})` returns undefined
   * (no opinion), `{deny: reason}`, `{approve: reason}` (ask a human) or `{allow: reason}`.
   * `settingsOf(owner)` gives a plugin's effective settings; policies get no kernel object.
   * Precedence: deny > approve > allow. ACT runs without a human only if some policy says allow;
   * with no policy loaded (or none with an opinion) ACT waits for approval: it fails closed.
   */
  addPolicy(p: Policy, owner: string = 'kernel'): void {
    if (!p?.id || typeof p.check !== 'function') {
      throw new Error('policy needs {id, check()}')
    }
    this.policies.push({ ...p, owner })
  }

  /**
   * Resolve a pending approval (called by POST /approvals after it logged the event).
   * `decision.args`: arguments edited by the approver (already validated by the caller).
   * Returns false when nothing was waiting for that call.
   */
  resolveApproval(session: string, callId: string, decision: ApprovalDecision): boolean {
    const p = this.pending.get(`${session}:${callId}`)
    if (!p) {
      return false
    }
    p.resolve(decision)
    return true
  }

  /**
   * Run one tool call end to end (log, validate, policies, approval, run, log the result).
   * Returns the payload of the logged tool_result event.
   */
  async dispatch(
    sessionId: string,
    call: DispatchCall,
    { actor = 'agent', signal, meta = {}, caller }: DispatchOpts = {},
  ): Promise<ToolResultPayload> {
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

    /** Build, log and return the tool_result payload (big outputs are stored as a blob). */
    const finish = (r: ToolResult): ToolResultPayload => {
      const full = String(r.content ?? '')
      let content = full
      let truncated = false
      let full_ref: string | undefined
      if (full.length > MAX_INLINE) {
        full_ref = k.blobs.put(full)
        content =
          full.slice(0, MAX_INLINE) +
          `\n…[truncated; ${full.length - MAX_INLINE} more characters stored]`
        truncated = true
      }
      const payload: ToolResultPayload = {
        call_id: call.id,
        ok: !r.isError && !r.aborted,
        content,
        ...(r.data !== undefined ? { data: r.data } : {}),
        ...(r.aborted ? { aborted: true as const } : {}),
        ...(truncated && full_ref ? { truncated, full_ref } : {}),
        ...(r.denied ? { denied: true as const } : {}),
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
    /** Policy input for these arguments; marks each policy's owner as invoked in the session. */
    const inputFor = (a: Record<string, unknown> | undefined) => ({
      session: sessionId,
      call: { id: call.id, name: call.name, args: a ?? {} },
      spec,
      actor,
      // not the kernel (finding F): a policy reads a tool owner's settings, nothing else
      settingsOf: (owner: string) => k.settingsOf(owner),
      // the operator's config of a plugin: what may loosen a check (settingsOf is the plugin's own)
      configOf: (owner: string) => k.configOf(owner),
    })
    const chain = this.policies.map((p) => ({
      ...p,
      /** Run the policy, recording that its plugin judged a call in this session (reach). */
      check: (input: PolicyInput) => {
        k.markInvoked(p.owner, sessionId) // a policy may read the session it judges
        return p.check(input)
      },
    }))
    const v = await decide(chain, inputFor(call.args), spec.tier, (p, d) => {
      if (d) {
        k.log.debug(`policy "${p.id}" on ${call.name}`, {
          session: sessionId,
          call: call.id,
          decision: d,
        })
      }
    })
    if (v.kind === 'failed') {
      return finish({
        isError: true,
        content: `Policy "${v.policy.id}" (plugin ${v.policy.owner}) failed (${v.error}); refusing to run the tool.`,
        denied: true,
      })
    }
    if (v.kind === 'deny') {
      return finish({
        isError: true,
        denied: true,
        content: `Denied by policy "${v.policy.id}": ${v.reason}`,
      })
    }
    const { approve, allowed } = v

    k.log.debug(`tool ${call.name} gate`, {
      session: sessionId,
      call: call.id,
      actor,
      tier: spec.tier,
      allowed,
      approve: approve || null,
    })
    // a human-approved mandate of this chat may cover the call: it runs without a card (the
    // dispatcher never asks a mandate about a denial; it only replaces the question)
    let covered: { mandate: string; rule: string; cost: number } | null = null
    if (approve && k.mandates) {
      const c = await k.mandates.cover(
        sessionId,
        { id: call.id, name: call.name, ...(call.args ? { args: call.args } : {}) },
        spec,
      )
      if ('mandate' in c) {
        covered = c
        k.mandates.logUse(sessionId, {
          ...c,
          call_id: call.id,
          tool: call.name,
          actor,
        })
      } else {
        k.log.debug(`tool ${call.name} not covered by a mandate: ${c.reason}`, {
          session: sessionId,
          call: call.id,
        })
      }
    }
    if (approve && !covered) {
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
      const decision = await new Promise<ApprovalDecision>((resolve) => {
        const key = `${sessionId}:${call.id}`
        /** Settle the approval: stop waiting and hand the decision to the dispatcher. */
        const done = (d: ApprovalDecision) => {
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
        const v2 = await decide(chain, inputFor(decision.args), Tier.READ)
        if (v2.kind !== 'pass') {
          const reason = v2.kind === 'deny' ? v2.reason : `policy failed (${v2.error})`
          return finish({
            isError: true,
            denied: true,
            content: `Edited arguments denied by policy "${v2.policy.id}": ${reason}`,
          })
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
    const ctx: ToolContext = {
      session: sessionId,
      callId: call.id,
      signal: ac.signal,
      actor,
      /** Report progress to the UI (ephemeral, not logged). */
      emit: (o) => k.emit(sessionId, 'progress', { call_id: call.id, ...o }),
    }
    // the tool's plugin may now read and write this session (kernel.sessionAccess)
    k.markInvoked(spec.owner, sessionId)
    const runKey = `${sessionId}:${call.id}`
    this.running.set(runKey, { session: sessionId, name: call.name, since: Date.now() })
    try {
      const out = (await spec.run(args ?? {}, ctx)) || {}
      return finish(typeof out === 'string' ? { content: out } : out)
    } catch (e) {
      return finish(
        ac.signal.aborted
          ? { aborted: true, content: 'Cancelled by the user.' }
          : { isError: true, content: toolFailure(e, spec) },
      )
    } finally {
      this.running.delete(runKey)
      if (timer) {
        clearTimeout(timer)
      }
      signal?.removeEventListener('abort', onAbort)
    }
  }
}
