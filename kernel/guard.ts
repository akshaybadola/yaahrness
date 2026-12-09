/**
 * Request guard. The API can spend money (LLM key) and run code (tools), so it must not be reachable
 * by arbitrary web pages: it blocks DNS rebinding (Host header), cross-site requests (Origin and
 * Sec-Fetch-Site). Authentication (token header or sign-in cookie) is in kernel/auth.js and the
 * kernel's request handler.
 *
 * Example:
 *   checkRequest(req)              // { ok: true }  or  { ok: false, reason: '...' }
 */
import type { IncomingMessage } from 'node:http'
import { env } from './util.js'

const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i

/**
 * Extra allowed Host header values from the ALLOWED_HOSTS environment variable (comma separated).
 */
function extraHosts(): string[] {
  return env('ALLOWED_HOSTS')
    .split(',')
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean)
}

/**
 * Check the Host, Origin and Sec-Fetch-Site headers of a request.
 */
export function checkRequest(
  req: Pick<IncomingMessage, 'headers'>,
): { ok: true } | { ok: false; reason: string } {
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
  // "same-site" too: cookies ignore ports, so another app on localhost:<other port> is the same site
  const site = req.headers['sec-fetch-site']
  if (site === 'cross-site' || site === 'same-site') {
    return { ok: false, reason: 'Cross-site requests are not allowed.' }
  }
  return { ok: true }
}

// the token helpers live with the sign-in code; re-exported for older imports
export { newToken, tokenMatches } from './auth.ts'
