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

/**
 * Check a host name against a parsed allowlist.
 * "example.com" matches only that host, "*.example.com" matches subdomains but not the apex.
 *
 * @param {{exact: Set<string>, suffix: string[]}} allow  result of parseAllow()
 * @param {string} host  host name as sent by the client
 * @returns {boolean}
 */
export function matches({ exact, suffix }, host) {
  const name = String(host).toLowerCase().replace(/\.$/, '')
  if (exact.has(name)) {
    return true
  }
  return suffix.some((s) => name.endsWith(s) && name.length > s.length)
}

/**
 * Parse allowlist file text: one host per line, "#" starts a comment, "*.x.com" is a subdomain wildcard.
 *
 * @param {string} text
 * @returns {{exact: Set<string>, suffix: string[]}}  suffixes keep their leading dot (".x.com")
 */
export function parseAllow(text) {
  const exact = new Set()
  const suffix = []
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
