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

/**
 * Normalize a provides list/map to `[{name, version}]`.
 *
 * @param {string[]|object|undefined} p
 * @returns {{name: string, version: string}[]}
 */
export function providesOf(p) {
  if (Array.isArray(p)) {
    return p.map((name) => ({ name, version: DEFAULT_SERVICE_VERSION }))
  }
  return Object.entries(p || {}).map(([name, version]) => ({ name, version: String(version) }))
}

/**
 * Normalize a requires/optional list/map to `[{name, range}]`.
 *
 * @param {string[]|object|undefined} r
 * @returns {{name: string, range: string}[]}
 */
export function needsOf(r) {
  if (Array.isArray(r)) {
    return r.map((name) => ({ name, range: '*' }))
  }
  return Object.entries(r || {}).map(([name, range]) => ({ name, range: String(range || '*') }))
}

/**
 * Service names a manifest provides / requires (for code that only needs names).
 *
 * @param {object} m
 * @returns {{provides: string[], requires: string[], optional: string[]}}
 */
export function serviceNames(m) {
  return {
    provides: providesOf(m.provides).map((s) => s.name),
    requires: needsOf(m.requires).map((s) => s.name),
    optional: needsOf(m.optional).map((s) => s.name),
  }
}

/**
 * Problems in a manifest's dependency fields (bad versions or ranges).
 *
 * @param {object} m
 * @returns {string[]}
 */
export function manifestProblems(m) {
  const out = []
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
 *
 * @param {object[]} manifests
 * @param {string} [kernelVersion]
 * @returns {object}  {providers(name, enabled?), check(id, enabled), plan(id, on, enabled)}
 */
export function depGraph(manifests, kernelVersion = '0.0.0') {
  const byId = new Map(manifests.map((m) => [m.id, m]))

  /**
   * Plugins providing a service (optionally only among `enabled`), with versions.
   *
   * @param {string} name
   * @param {Set<string>} [enabled]
   * @returns {{id: string, version: string}[]}
   */
  function providers(name, enabled) {
    const out = []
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
  const satisfying = (list, range) =>
    list.filter(
      (p) =>
        semver.valid(p.version) && semver.satisfies(p.version, range, { includePrerelease: true }),
    )

  /**
   * Why a plugin cannot load with this set of enabled plugins (empty: it can).
   *
   * @param {string} id
   * @param {Set<string>} enabled
   * @returns {string[]}
   */
  function check(id, enabled) {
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
   *
   * @param {string} id
   * @param {boolean} on
   * @param {Set<string>} enabled  currently enabled ids
   * @returns {{enable: string[], disable: string[], problems: string[]}}
   */
  function plan(id, on, enabled) {
    const next = new Set(enabled)
    const enable = []
    const disable = []
    const problems = []
    if (on) {
      const queue = [id]
      next.add(id)
      while (queue.length) {
        const cur = byId.get(queue.shift())
        for (const need of needsOf(cur?.requires)) {
          if (satisfying(providers(need.name, next), need.range).length) {
            continue
          }
          const cands = satisfying(providers(need.name), need.range).map((p) => byId.get(p.id))
          if (!cands.length) {
            problems.push(
              `${cur.id} requires service "${need.name}" ${need.range}, which no installed plugin provides`,
            )
            continue
          }
          cands.sort((a, b) => (b.default !== false) - (a.default !== false))
          const pick = cands[0].id
          if (cands.length > 1) {
            problems.push(
              `"${need.name}" for ${cur.id}: chose ${pick} (also: ${cands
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
