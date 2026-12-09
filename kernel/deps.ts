/**
 * Plugin dependencies, package-manager style: plugins provide versioned services and require
 * services by semver range; the kernel itself is matched by `engines.harness`.
 *
 * Manifest forms (both accepted):
 *   "provides": ["llm"]                    // service version 1.0.0
 *   "provides": { "llm": "1.2.0" }
 *   "requires": ["sandbox"]                // any version
 *   "requires": { "sandbox": "^1.0.0" }    // optional: same shape
 *   "engines":  { "harness": ">=0.1.0" }
 *
 * Example:
 *   const g = depGraph(manifests)
 *   g.check('agent-loop', enabledIds)        // [] or ['requires service "llm" (^1.0.0) …']
 *   g.plan('agent-loop', true, enabledIds)   // { enable: ['llm'], disable: [], problems: [] }
 *   g.plan('llm', false, enabledIds)         // { enable: [], disable: ['agent-loop', …], problems: [] }
 */
import semver from 'semver'

/** Version of a service declared without one. */
export const DEFAULT_SERVICE_VERSION = '1.0.0'

/** The manifest fields read here. */
export interface DepManifest {
  id: string
  provides?: unknown
  requires?: unknown
  optional?: unknown
  engines?: { harness?: string } | undefined
  default?: boolean | undefined
}

export interface DepGraph {
  providers(name: string, enabled?: Set<string>): Array<{ id: string; version: string }>
  check(id: string, enabled: Set<string>): string[]
  plan(
    id: string,
    on: boolean,
    enabled: Set<string>,
  ): { enable: string[]; disable: string[]; problems: string[] }
}

/**
 * Normalize a provides list/map to `[{name, version}]`.
 */
export function providesOf(p: unknown): Array<{ name: string; version: string }> {
  if (Array.isArray(p)) {
    return p.map((name) => ({ name: String(name), version: DEFAULT_SERVICE_VERSION }))
  }
  return Object.entries((p as Record<string, unknown>) || {}).map(([name, version]) => ({
    name,
    version: String(version),
  }))
}

/**
 * Normalize a requires/optional list/map to `[{name, range}]`.
 */
export function needsOf(r: unknown): Array<{ name: string; range: string }> {
  if (Array.isArray(r)) {
    return r.map((name) => ({ name: String(name), range: '*' }))
  }
  return Object.entries((r as Record<string, unknown>) || {}).map(([name, range]) => ({
    name,
    range: String(range || '*'),
  }))
}

/**
 * Service names a manifest provides / requires (for code that only needs names).
 */
export function serviceNames(m: Partial<DepManifest>): {
  provides: string[]
  requires: string[]
  optional: string[]
} {
  return {
    provides: providesOf(m.provides).map((s) => s.name),
    requires: needsOf(m.requires).map((s) => s.name),
    optional: needsOf(m.optional).map((s) => s.name),
  }
}

/**
 * Problems in a manifest's dependency fields (bad versions or ranges).
 */
export function manifestProblems(m: Partial<DepManifest>): string[] {
  const out: string[] = []
  for (const s of providesOf(m.provides)) {
    if (!semver.valid(s.version)) {
      out.push(`provides "${s.name}": "${s.version}" is not a version`)
    }
  }
  for (const s of [...needsOf(m.requires), ...needsOf(m.optional)]) {
    if (!semver.validRange(s.range)) {
      out.push(`requires "${s.name}": "${s.range}" is not a version range`)
    }
  }
  const eng = m.engines?.harness
  if (eng && !semver.validRange(eng)) {
    out.push(`engines.harness: "${eng}" is not a version range`)
  }
  return out
}

/**
 * Build the dependency graph of all discovered manifests.
 */
export function depGraph(manifests: DepManifest[], kernelVersion: string = '0.0.0'): DepGraph {
  const byId = new Map(manifests.map((m) => [m.id, m]))

  /**
   * Plugins providing a service (optionally only among `enabled`), with versions.
   */
  function providers(name: string, enabled?: Set<string>): Array<{ id: string; version: string }> {
    const out: Array<{ id: string; version: string }> = []
    for (const m of manifests) {
      if (enabled && !enabled.has(m.id)) {
        continue
      }
      for (const s of providesOf(m.provides)) {
        if (s.name === name) {
          out.push({ id: m.id, version: s.version })
        }
      }
    }
    return out
  }

  /** Does some provider in `list` satisfy `range`? */
  const satisfying = (
    list: Array<{ id: string; version: string }>,
    range: string,
  ): Array<{ id: string; version: string }> =>
    list.filter(
      (p) =>
        semver.valid(p.version) && semver.satisfies(p.version, range, { includePrerelease: true }),
    )

  /**
   * Why a plugin cannot load with this set of enabled plugins (empty: it can).
   */
  function check(id: string, enabled: Set<string>): string[] {
    const m = byId.get(id)
    if (!m) {
      return [`unknown plugin "${id}"`]
    }
    const out = [...manifestProblems(m)]
    const eng = m.engines?.harness
    if (eng && semver.validRange(eng) && !semver.satisfies(kernelVersion, eng)) {
      out.push(`needs harness ${eng} (this is ${kernelVersion})`)
    }
    for (const need of needsOf(m.requires)) {
      const have = providers(need.name, enabled)
      if (!have.length) {
        out.push(
          `requires service "${need.name}"${need.range !== '*' ? ` (${need.range})` : ''}, which no enabled plugin provides`,
        )
      } else if (!satisfying(have, need.range).length) {
        const list = have.map((p) => `${p.id} provides ${p.version}`).join(', ')
        out.push(`requires service "${need.name}" ${need.range}, but ${list}`)
      }
    }
    for (const need of needsOf(m.optional)) {
      const have = providers(need.name, enabled)
      if (have.length && !satisfying(have, need.range).length) {
        out.push(
          `optional service "${need.name}" ${need.range} does not match ${have.map((p) => `${p.id} ${p.version}`).join(', ')}`,
        )
      }
    }
    for (const s of providesOf(m.provides)) {
      const others = providers(s.name, enabled).filter((p) => p.id !== id)
      if (others.length) {
        out.push(
          `service "${s.name}" is also provided by ${others.map((p) => p.id).join(', ')}; enable only one`,
        )
      }
    }
    return out
  }

  /**
   * What else must change to enable or disable a plugin.
   *
   * Enabling pulls in, recursively, one provider for every required service that no enabled
   * plugin satisfies (preferring plugins enabled by default). Disabling also disables, recursively,
   * every enabled plugin that requires a service only the disabled ones provide.
   */
  function plan(id: string, on: boolean, enabled: Set<string>) {
    const next = new Set(enabled)
    const enable: string[] = []
    const disable: string[] = []
    const problems: string[] = []
    if (on) {
      const queue = [id]
      next.add(id)
      while (queue.length) {
        const cur = byId.get(queue.shift() as string)
        for (const need of needsOf(cur?.requires)) {
          if (satisfying(providers(need.name, next), need.range).length) {
            continue
          }
          const cands = satisfying(providers(need.name), need.range)
            .map((p) => byId.get(p.id))
            .filter((c): c is DepManifest => !!c)
          if (!cands.length) {
            problems.push(
              `${cur?.id} requires service "${need.name}" ${need.range}, which no installed plugin provides`,
            )
            continue
          }
          cands.sort((a, b) => Number(b.default !== false) - Number(a.default !== false))
          const pick = (cands[0] as DepManifest).id
          if (cands.length > 1) {
            problems.push(
              `"${need.name}" for ${cur?.id}: chose ${pick} (also: ${cands
                .slice(1)
                .map((c) => c.id)
                .join(', ')})`,
            )
          }
          next.add(pick)
          enable.push(pick)
          queue.push(pick)
        }
      }
    } else {
      next.delete(id)
      let changed = true
      while (changed) {
        changed = false
        for (const other of [...next]) {
          const m = byId.get(other)
          const broken = needsOf(m?.requires).some(
            (need) => !satisfying(providers(need.name, next), need.range).length,
          )
          if (broken) {
            next.delete(other)
            disable.push(other)
            changed = true
          }
        }
      }
    }
    return { enable, disable, problems }
  }

  return { providers, check, plan }
}
