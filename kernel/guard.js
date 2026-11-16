import crypto from 'node:crypto'
import { env } from './util.js'

// The API can spend your money (LLM key) and run code (tools), so it must not be reachable by
// arbitrary web pages: block DNS-rebinding (Host), cross-site requests (Origin / Sec-Fetch-Site),
// and require a per-process random token for everything that executes code.
const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i
const extraHosts = () => env('ALLOWED_HOSTS').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean)

export function checkRequest(req) {
  const host = String(req.headers.host || '').toLowerCase()
  if (!LOCAL.test(host) && !extraHosts().includes(host)) {
    return { ok: false, reason: `Host "${host}" is not allowed. Set ALLOWED_HOSTS=${host} to permit it.` }
  }
  const origin = req.headers.origin
  if (origin) {
    let oh = ''
    try { oh = new URL(origin).host.toLowerCase() } catch {}
    if (oh !== host) return { ok: false, reason: 'Cross-origin requests are not allowed.' }
  }
  if (req.headers['sec-fetch-site'] === 'cross-site') return { ok: false, reason: 'Cross-site requests are not allowed.' }
  return { ok: true }
}

export const newToken = () => crypto.randomBytes(24).toString('hex')

export function tokenMatches(expected, given) {
  const a = Buffer.from(String(expected))
  const b = Buffer.from(String(given || ''))
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}
