/**
 * Trusted "always allow" grants: which `approval` events the policies may honour, and the
 * per-session grant sets built from them (shared by the kernel, approvals and guard).
 *
 * Example:
 *   const set = { tools: new Set<string>(), plugins: new Set<string>() }
 *   addGrant(set, event)        // ignored unless isTrustedGrant(event)
 *   grantReason(set, spec)      // '"bash" is always allowed in this session' | null
 */
import type { ApprovalPayload, LogEvent, TrustedGrant } from './types.ts'

/**
 * Is this event a remembered "always allow" grant the policies may honour? Only the kernel writes
 * `approval` events (the user's answer: actor "user"; k.approvals.grant: actor "kernel"); a plugin
 * cannot (KERNEL_KINDS in kernel/index.js). Older logs may hold plugin-written approvals: those
 * carry another actor or an `origin` and are ignored.
 *
 * Shared by the kernel, approvals and guard: the one definition of "trusted grant" (P2).
 */
export function isTrustedGrant(e: unknown): e is TrustedGrant {
  if (!e || typeof e !== 'object') {
    return false
  }
  const ev = e as Partial<LogEvent<Partial<ApprovalPayload>>>
  return (
    ev.kind === 'approval' &&
    !ev.origin &&
    (ev.actor === 'user' || ev.actor === 'kernel') &&
    ev.payload?.granted === true &&
    ev.payload?.remember === true
  )
}

/** Tools and whole plugins the user chose to "always allow" in one session. */
export interface GrantSet {
  readonly tools: Set<string>
  readonly plugins: Set<string>
}

/** Add one event to a session's grants if it is a trusted grant (anything else is ignored). */
export function addGrant(g: GrantSet, e: unknown): void {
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

/** Why a remembered grant covers this tool, or null. */
export function grantReason(
  g: GrantSet,
  spec: { name: string; owner?: string | undefined },
): string | null {
  if (spec.owner && g.plugins.has(spec.owner)) {
    return `all "${spec.owner}" tools are allowed in this session`
  }
  return g.tools.has(spec.name) ? `"${spec.name}" is always allowed in this session` : null
}

/**
 * Per-session grant sets, built lazily from the log and kept current from `approval` events.
 * The one implementation used by the approvals and guard policies (they must agree on what is
 * allowed).
 *
 * Example:
 *   const cache = new GrantCache((s) => k.log.readAll(s))
 *   k.events.on('approval', (e) => cache.onApproval(e))
 *   cache.reason(session, spec)   // 'all "trainer" tools are allowed in this session' | null
 */
export class GrantCache {
  private readonly sets = new Map<string, GrantSet>()
  private readonly readAll: (session: string) => readonly unknown[]
  /** `readAll(session)`: the session's events, to build its grants on first use. */
  constructor(readAll: (session: string) => readonly unknown[]) {
    this.readAll = readAll
  }

  /** The session's grants (read from its log the first time). */
  of(session: string): GrantSet {
    let g = this.sets.get(session)
    if (!g) {
      g = { tools: new Set(), plugins: new Set() }
      for (const e of this.readAll(session)) {
        addGrant(g, e)
      }
      this.sets.set(session, g)
    }
    return g
  }

  /** A new `approval` event: update a session already read (others read it from the log later). */
  onApproval(e: { session?: unknown }): void {
    const g = typeof e?.session === 'string' ? this.sets.get(e.session) : undefined
    if (g) {
      addGrant(g, e)
    }
  }

  /** Why a remembered grant covers this tool in the session, or null. */
  reason(session: string, spec: { name: string; owner?: string | undefined }): string | null {
    return grantReason(this.of(session), spec)
  }
}
