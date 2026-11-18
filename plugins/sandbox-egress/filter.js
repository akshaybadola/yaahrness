/**
 * Pure helpers for the egress proxy: allowlist matching, private-address detection and
 * "connect to the first reachable address". No state, no sockets opened at import time,
 * so they are unit-tested directly (tests/egress.test.mjs).
 *
 * Example:
 *   const allow = parseAllow('example.com\n*.pypi.org\n')
 *   matches(allow, 'example.com')        // true
 *   matches(allow, 'files.pypi.org')     // true  (subdomain wildcard)
 *   matches(allow, 'pypi.org')           // false (wildcards never match the apex)
 *   isPrivateIp('169.254.169.254')       // true  (cloud metadata address)
 *   const socket = await connectAny([{ address: '::1' }, { address: '127.0.0.1' }], 8080)
 */
import net from 'node:net'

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

/**
 * True for addresses a sandbox must never reach through the proxy: loopback, RFC1918, link-local
 * (including the 169.254.169.254 cloud metadata service), CGNAT, multicast, ULA, documentation ranges.
 *
 * @param {string} ip  IPv4 or IPv6 literal
 * @returns {boolean}
 */
export function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    return isPrivateIpv4(ip)
  }
  const v = ip.toLowerCase()
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v)
  if (mapped) {
    return isPrivateIp(mapped[1])
  }
  return (
    v === '::' ||
    v === '::1' ||
    /^f[cd]/.test(v) ||
    /^fe[89ab]/.test(v) ||
    v.startsWith('ff') ||
    v.startsWith('2001:db8') ||
    v.startsWith('64:ff9b')
  )
}

/**
 * IPv4 half of isPrivateIp().
 *
 * @param {string} ip  dotted quad
 * @returns {boolean}
 */
function isPrivateIpv4(ip) {
  const [a, b] = ip.split('.').map(Number)
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  )
}

/**
 * Connect to the first address that accepts the connection. The addresses are the ones the proxy
 * validated itself, never an address chosen by the client (so DNS rebinding cannot redirect it).
 *
 * @param {{address: string}[]} addrs  resolved addresses, tried in order
 * @param {number} port
 * @returns {Promise<net.Socket>}  a connected socket; rejects with the last error if none connects
 */
export function connectAny(addrs, port) {
  return new Promise((resolve, reject) => {
    let index = 0

    /** Try the next address, or fail when we ran out. */
    const tryNext = (lastError) => {
      if (index >= addrs.length) {
        reject(lastError || new Error('no address reachable'))
        return
      }
      const socket = net.connect({ host: addrs[index].address, port })
      index += 1
      socket.once('error', tryNext)
      socket.once('connect', () => {
        socket.removeListener('error', tryNext)
        socket.on('error', () => {}) // callers attach their own handlers; never crash on a late error
        resolve(socket)
      })
    }

    tryNext()
  })
}
