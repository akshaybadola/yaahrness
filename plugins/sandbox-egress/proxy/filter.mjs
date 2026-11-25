/*
 * Pure helpers for the egress proxy (unit-tested without opening sockets).
 * Example: matches(parseAllow('*.pypi.org'), 'files.pypi.org') // true
 */
import net from 'node:net'

// allowlist semantics: "example.com" = that host only; "*.example.com" = subdomains only (not the apex)
/** True when host is an exact match or under an allowed suffix. */
export const matches = ({ exact, suffix }, host) => {
  host = String(host).toLowerCase().replace(/\.$/, '')
  return exact.has(host) || suffix.some((s) => host.endsWith(s) && host.length > s.length)
}
/** Parses allowlist text into {exact, suffix} sets. */
export function parseAllow(text) {
  const exact = new Set(),
    suffix = []
  for (const raw of text.split('\n')) {
    const l = raw.replace(/#.*/, '').trim().toLowerCase()
    if (!l) {
      continue
    }
    if (l.startsWith('*.')) {
      suffix.push(l.slice(1))
    } else {
      exact.add(l)
    }
  }
  return { exact, suffix }
}
/** True for loopback, private, link-local and other non-public addresses. */
export function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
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

// connect to the first address that accepts (the addresses are the ones we validated, never the client's choice)
/** Connects to the first reachable address in addrs. */
export function connectAny(addrs, port) {
  return new Promise((resolve, reject) => {
    let i = 0
    /** Tries the next address after a failure. */
    const next = (lastErr) => {
      if (i >= addrs.length) {
        return reject(lastErr || new Error('no address reachable'))
      }
      const sock = net.connect({ host: addrs[i++].address, port })
      sock.once('error', next)
      sock.once('connect', () => {
        sock.removeListener('error', next)
        sock.on('error', () => {})
        resolve(sock)
      })
    }
    next()
  })
}
