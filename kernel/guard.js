/**
 * Request guard. The API can spend money (LLM key) and run code (tools), so it must not be reachable
 * by arbitrary web pages: it blocks DNS rebinding (Host header), cross-site requests (Origin and
 * Sec-Fetch-Site) and requires a per-process random token for everything that executes code.
 *
 * Example:
 *   const token = newToken()
 *   checkRequest(req)              // { ok: true }  or  { ok: false, reason: '...' }
 *   tokenMatches(token, header)    // constant-time comparison
 */
import crypto from 'node:crypto'
import { env } from './util.js'

const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i

/**
 * Extra allowed Host header values from the ALLOWED_HOSTS environment variable (comma separated).
 *
 * @returns {string[]}
 */
function extraHosts() {
  return env('ALLOWED_HOSTS')
    .split(',')
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean)
}

/**
 * Check the Host, Origin and Sec-Fetch-Site headers of a request.
 *
 * @param {import('node:http').IncomingMessage} req
 * @returns {{ok: true} | {ok: false, reason: string}}
 */
export function checkRequest(req) {
  const host = String(req.headers.host || '').toLowerCase()
  if (!LOCAL.test(host) && !extraHosts().includes(host)) {
    return {
      ok: false,
      reason: `Host "${host}" is not allowed. Set ALLOWED_HOSTS=${host} to permit it.`,
    }
  }
  const origin = req.headers.origin
  if (origin) {
    let originHost = ''
    try {
      originHost = new URL(origin).host.toLowerCase()
    } catch {
      originHost = ''
    }
    if (originHost !== host) {
      return { ok: false, reason: 'Cross-origin requests are not allowed.' }
    }
  }
  if (req.headers['sec-fetch-site'] === 'cross-site') {
    return { ok: false, reason: 'Cross-site requests are not allowed.' }
  }
  return { ok: true }
}

/**
 * Create a random API token (48 hex characters).
 *
 * @returns {string}
 */
export const newToken = () => crypto.randomBytes(24).toString('hex')

/**
 * Compare a given token with the expected one in constant time.
 *
 * @param {string} expected
 * @param {string | undefined} given
 * @returns {boolean}
 */
export function tokenMatches(expected, given) {
  const a = Buffer.from(String(expected))
  const b = Buffer.from(String(given || ''))
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}
