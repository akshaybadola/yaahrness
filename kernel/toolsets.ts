/**
 * Toolsets and modes: the checks the kernel applies to what plugins declare.
 *
 * A plugin's manifest may declare `toolsets` (`{id: about}`: named slices of its tools) and
 * suggest `modes`. A tool registers with `toolset: "<id>"`; a context block may carry a `toolset`
 * (shown only while that toolset is offered) or a `playbook` (shown only while a mode names it).
 * All of it decides what the *model is shown*. It is not a security boundary: every call still
 * goes through the dispatcher's policies and approvals.
 *
 * Example:
 *   cleanToolsets({ search: 'find papers', 'Bad Id': 'x' })
 *   // { toolsets: { search: 'find papers' }, problems: ['toolset "Bad Id": ...'] }
 */
import type { ModeDef, Tier, ToolsetInfo } from '../sdk/types.ts'

/** Ids of toolsets, playbooks and modes: lower case, digits and dashes. */
export const ID_RE = /^[a-z][a-z0-9-]{0,31}$/
/** Plugin ids as they appear in mode entries. */
const PLUGIN_RE = /^[a-z][a-z0-9_-]{0,63}$/
/** Longest "about" of a toolset (it is shown to the model in the tool index). */
export const MAX_ABOUT = 200
/** Longest "when" of a mode (it is shown to the router). */
export const MAX_WHEN = 300
/** Longest playbook text a context block may carry (characters). */
export const MAX_PLAYBOOK_CHARS = 8000
/** Most toolsets one plugin declares, most modes one config or manifest holds. */
const MAX_ITEMS = 32
/** The tool tiers a mode may keep. */
const TIERS: readonly string[] = ['READ', 'ACT', 'APPROVE']
/** Largest tool-call budget of a mode. */
export const MAX_BUDGET = 200

/**
 * A valid `callBudget` (an integer from 1 to MAX_BUDGET), or why it is not one.
 *
 * Example: budgetOf(12)   // { ok: 12 }
 */
export function budgetOf(x: unknown): { ok: number } | { bad: string } {
  return typeof x === 'number' && Number.isInteger(x) && x >= 1 && x <= MAX_BUDGET
    ? { ok: x }
    : { bad: `callBudget must be an integer from 1 to ${MAX_BUDGET}` }
}

/** The plain-text, single-line form of a short label (control characters become spaces). */
function oneLine(x: unknown, max: number): string {
  return String(x ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim()
    .slice(0, max)
}

/**
 * The valid entries of a manifest's `toolsets` (`{id: about}`) and what was wrong with the rest.
 *
 * Example: cleanToolsets({ base: 'always on' }).toolsets   // { base: 'always on' }
 */
export function cleanToolsets(raw: unknown): {
  toolsets: Record<string, string>
  problems: string[]
} {
  const out: Record<string, string> = {}
  const problems: string[] = []
  if (raw === undefined || raw === null) {
    return { toolsets: out, problems }
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { toolsets: out, problems: ['toolsets must be an object {id: about}'] }
  }
  for (const [id, about] of Object.entries(raw as Record<string, unknown>)) {
    if (Object.keys(out).length >= MAX_ITEMS) {
      problems.push(`more than ${MAX_ITEMS} toolsets: "${id}" and the rest are ignored`)
      break
    }
    if (!ID_RE.test(id)) {
      problems.push(`toolset "${id}": ids are lower case letters, digits and dashes (32 at most)`)
    } else if (typeof about !== 'string') {
      problems.push(`toolset "${id}": about must be a string`)
    } else {
      out[id] = oneLine(about, MAX_ABOUT)
    }
  }
  return { toolsets: out, problems }
}

/** A list of strings, or null when it is not one. */
function strings(x: unknown): string[] | null {
  return Array.isArray(x) && x.every((v) => typeof v === 'string') ? (x as string[]) : null
}

/** Whether `ref` is a mode entry: `<plugin>` or `<plugin>.<toolset>`. */
export function isToolsetRef(ref: string): boolean {
  const [plugin, set, extra] = ref.split('.')
  return (
    PLUGIN_RE.test(plugin ?? '') && (set === undefined || ID_RE.test(set)) && extra === undefined
  )
}

/**
 * The valid entries of a `modes.defs` config object or a manifest's `modes` (`{id: {when,
 * toolsets, off?, playbook?}}`) and what was wrong with the rest.
 *
 * `own` is set for a plugin's suggestions: they may name only that plugin's toolsets (a bare
 * `"base"` means `<own>.base`), cannot turn other plugins off and cannot name another plugin's
 * playbook. `tiers` and `callBudget` only narrow what is offered, so suggestions may set them. Config entries (written by the operator) have no such limits.
 *
 * Example: cleanModes({ search: { when: 'find papers', toolsets: ['discovery.search'] } }).modes
 */
export function cleanModes(
  raw: unknown,
  own?: string,
): { modes: Record<string, ModeDef>; problems: string[] } {
  const out: Record<string, ModeDef> = {}
  const problems: string[] = []
  if (raw === undefined || raw === null) {
    return { modes: out, problems }
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { modes: out, problems: ['modes must be an object {id: {when, toolsets}}'] }
  }
  for (const [id, def] of Object.entries(raw as Record<string, any>)) {
    const bad = (why: string) => problems.push(`mode "${id}": ${why}`)
    if (Object.keys(out).length >= MAX_ITEMS) {
      problems.push(`more than ${MAX_ITEMS} modes: "${id}" and the rest are ignored`)
      break
    }
    if (!ID_RE.test(id)) {
      bad('ids are lower case letters, digits and dashes (32 at most)')
      continue
    }
    if (!def || typeof def !== 'object' || Array.isArray(def)) {
      bad('must be an object')
      continue
    }
    const when = oneLine(def.when, MAX_WHEN)
    if (!when) {
      bad('needs a "when" line (the router and the mode list show it)')
      continue
    }
    const sets = def.toolsets === undefined ? [] : strings(def.toolsets)
    const off = def.off === undefined ? [] : strings(def.off)
    if (!sets || !off) {
      bad('toolsets and off must be lists of strings')
      continue
    }
    const refs = own
      ? sets.map((s) => (s === own || s.includes('.') ? s : `${own}.${s}`))
      : [...sets]
    if (refs.some((r) => !isToolsetRef(r)) || off.some((p) => !PLUGIN_RE.test(p))) {
      bad('toolsets are "<plugin>.<toolset>" (or a plugin id), off are plugin ids')
      continue
    }
    if (own && (refs.some((r) => r !== own && !r.startsWith(own + '.')) || off.length)) {
      bad(`a plugin's suggestion may name only its own toolsets and turn no plugin off`)
      continue
    }
    let playbook: string | undefined
    if (def.playbook !== undefined && def.playbook !== null && def.playbook !== '') {
      const pb = String(def.playbook)
      const full = own && !pb.includes('.') ? `${own}.${pb}` : pb
      const [pp, name, extra] = full.split('.')
      if (!PLUGIN_RE.test(pp ?? '') || !ID_RE.test(name ?? '') || extra !== undefined) {
        bad('playbook is "<plugin>.<playbook>"')
        continue
      }
      if (own && pp !== own) {
        bad(`a plugin's suggestion may name only its own playbooks`)
        continue
      }
      playbook = full
    }
    let tiers: Tier[] | undefined
    if (def.tiers !== undefined && def.tiers !== null) {
      const t = strings(def.tiers)
      if (!t || !t.length || t.some((x) => !TIERS.includes(x))) {
        bad(`tiers must be a non-empty list of ${TIERS.join(', ')}`)
        continue
      }
      tiers = [...new Set(t)] as Tier[]
    }
    let callBudget: number | undefined
    if (def.callBudget !== undefined && def.callBudget !== null) {
      const b = budgetOf(def.callBudget)
      if ('bad' in b) {
        bad(b.bad)
        continue
      }
      callBudget = b.ok
    }
    out[id] = {
      when,
      toolsets: [...new Set(refs)],
      off: [...new Set(off)],
      ...(playbook ? { playbook } : {}),
      ...(tiers ? { tiers } : {}),
      ...(callBudget ? { callBudget } : {}),
    }
  }
  return { modes: out, problems }
}

/**
 * The toolsets running plugins declare, flattened.
 *
 * Example: toolsetsOf([{ id: 'discovery', toolsets: { base: 'always' } }])[0].id   // 'base'
 */
export function toolsetsOf(manifests: Iterable<{ id: string; toolsets?: unknown }>): ToolsetInfo[] {
  const out: ToolsetInfo[] = []
  for (const m of manifests) {
    for (const [id, about] of Object.entries(cleanToolsets(m.toolsets).toolsets)) {
      out.push({ plugin: m.id, id, about })
    }
  }
  return out
}
