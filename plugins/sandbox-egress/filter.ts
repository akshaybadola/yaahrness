/**
 * Pure allowlist helpers (no state, no I/O), shared with the egress_proxy.py file format:
 * one host per line, "#" comments, "*.x.com" = subdomains only (never the apex).
 *
 * Example:
 *   const allow = parseAllow('example.com\n*.pypi.org\n')
 *   matches(allow, 'example.com')        // true
 *   matches(allow, 'files.pypi.org')     // true  (subdomain wildcard)
 *   matches(allow, 'pypi.org')           // false (wildcards never match the apex)
 */

/** A parsed allowlist: exact host names and `.suffix`es (from `*.suffix` entries). */
export interface Allow {
  exact: Set<string>
  suffix: string[]
}

/**
 * Check a host name against a parsed allowlist.
 * "example.com" matches only that host, "*.example.com" matches subdomains but not the apex.
 */
export function matches({ exact, suffix }: Allow, host: string): boolean {
  const name = String(host).toLowerCase().replace(/\.$/, '')
  if (exact.has(name)) {
    return true
  }
  return suffix.some((s: string) => name.endsWith(s) && name.length > s.length)
}

/**
 * Parse allowlist file text: one host per line, "#" starts a comment, "*.x.com" is a subdomain wildcard.
 */
export function parseAllow(text: string): Allow {
  const exact = new Set<string>()
  const suffix: string[] = []
  for (const raw of text.split('\n')) {
    const line = raw.replace(/#.*/, '').trim().toLowerCase()
    if (!line) {
      continue
    }
    if (line.startsWith('*.')) {
      suffix.push(line.slice(1))
    } else {
      exact.add(line)
    }
  }
  return { exact, suffix }
}
