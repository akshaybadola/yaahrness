/**
 * Security headers for everything the kernel serves on the app origin (the web UI at `/`, the API
 * at `/api`, plugin pages), and the stricter rules for answers from plugins outside the kernel
 * process (K-21): they may not serve script or HTML into the app's origin.
 *
 * The app's policy allows only the app's own scripts, no remote images (a markdown image to an
 * outside host would leak data, K-9), no framing by other sites, no plugins (`object-src`).
 * A route sets its own `Content-Security-Policy` to be stricter (blobs, previews).
 *
 * Example:
 *   setDefaultHeaders(res)                                // before any handler
 *   res.setHeader('Content-Security-Policy', cspForHtml(html))   // a page with inline <script>
 *   const h = remoteAnswerHeaders(out.headers)            // headers of a process plugin's answer
 */
import crypto from 'node:crypto'
import type { ServerResponse } from 'node:http'

/** The app's Content-Security-Policy (extra script sources, e.g. inline-script hashes, appended). */
export function appCsp(scriptExtra: string[] = []): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'wasm-unsafe-eval'${scriptExtra.length ? ' ' + scriptExtra.join(' ') : ''}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "media-src 'self' blob: data:",
    "worker-src 'self' blob:",
    "frame-src 'self' blob:",
    "frame-ancestors 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join('; ')
}

/** Headers every answer on the app origin starts with (a handler may replace any of them). */
export const DEFAULT_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Content-Security-Policy': appCsp(),
  'X-Frame-Options': 'SAMEORIGIN',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
})

/** Set the default headers on a response (only those not set yet). */
export function setDefaultHeaders(res: ServerResponse): void {
  if (res.headersSent) {
    return
  }
  for (const [k, v] of Object.entries(DEFAULT_HEADERS)) {
    if (!res.hasHeader(k)) {
      res.setHeader(k, v)
    }
  }
}

/**
 * The app policy plus the hashes of the inline `<script>` blocks of `html`, for a page that keeps
 * its script inline (the trajectory viewer).
 */
export function cspForHtml(html: string): string {
  const hashes: string[] = []
  const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi
  for (let m = re.exec(html); m; m = re.exec(html)) {
    const body = m[1] ?? ''
    hashes.push(`'sha256-${crypto.createHash('sha256').update(body, 'utf8').digest('base64')}'`)
  }
  return appCsp(hashes)
}

/** Content types a plugin outside the kernel may answer with (anything else is sent as text). */
const REMOTE_TYPES = [
  /^application\/json\b/i,
  /^application\/(x-)?ndjson\b/i,
  /^application\/pdf\b/i,
  /^application\/octet-stream\b/i,
  /^application\/zip\b/i,
  /^text\/plain\b/i,
  /^text\/csv\b/i,
  /^text\/markdown\b/i,
  /^text\/event-stream\b/i,
  /^image\/(png|jpeg|gif|webp|avif)\b/i,
  /^audio\//i,
  /^video\//i,
]

/** Response headers a plugin outside the kernel may set (lower case; the rest are dropped). */
const REMOTE_HEADERS = new Set([
  'content-type',
  'content-length',
  'content-range',
  'content-disposition',
  'content-encoding',
  'accept-ranges',
  'cache-control',
  'etag',
  'last-modified',
  'expires',
  'vary',
  'location',
  'retry-after',
])

/**
 * The headers to send for an answer of a process plugin or plugin host (K-21): only allowlisted
 * headers (no Set-Cookie, Service-Worker-Allowed, Clear-Site-Data, CSP or CORS of its own), a
 * content type from the allowlist (HTML, script, SVG and XML become text/plain), `nosniff`, and
 * `Content-Security-Policy: sandbox`, so nothing it serves runs as the app even if opened as a
 * page. A `Location` must be a path on this origin. With `pages` (the harness's own plugins in a
 * host, e.g. sandbox-console's terminal page) HTML, CSS and script pass under the app's policy.
 *
 * Example:
 *   remoteAnswerHeaders({ 'Content-Type': 'text/html', 'Set-Cookie': 'x=1' })
 *   // {'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff',
 *   //  'content-security-policy': "sandbox; default-src 'none'", ...}
 */
export function remoteAnswerHeaders(
  headers: Record<string, unknown> | undefined | null,
  { pages = false }: { pages?: boolean } = {},
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers || {})) {
    const name = k.toLowerCase()
    if (!REMOTE_HEADERS.has(name) || v == null || typeof v === 'object') {
      continue
    }
    const value = String(v).replace(/[\r\n]/g, '')
    if (name === 'location' && !/^\/(?![/\\])/.test(value)) {
      continue
    }
    out[name] = value
  }
  const type = out['content-type']
  const page =
    pages && type && /^(text\/(html|css|javascript)|application\/javascript)\b/i.test(type)
  if (type && !page && !REMOTE_TYPES.some((re) => re.test(type))) {
    out['content-type'] = 'text/plain; charset=utf-8'
  }
  out['x-content-type-options'] = 'nosniff'
  // pages: the harness's own plugins (reviewed code shipped in <root>/plugins) may serve pages and
  // scripts in a host, under the app's policy; everyone else gets a sandbox
  out['content-security-policy'] = pages ? appCsp() : "sandbox; default-src 'none'"
  out['x-frame-options'] = 'SAMEORIGIN'
  out['cross-origin-resource-policy'] = 'same-origin'
  return out
}

/** Request headers a plugin outside the kernel receives (lower case; K-4: never credentials). */
const FORWARD_REQUEST = new Set([
  'accept',
  'accept-language',
  'accept-encoding',
  'content-type',
  'content-length',
  'range',
  'if-range',
  'if-none-match',
  'if-modified-since',
  'user-agent',
  'cache-control',
])

/**
 * The request headers to hand to a route handler outside the kernel process (K-4): an allowlist,
 * so the sign-in cookie, `x-harness-token`, `authorization` and proxy headers never leave the
 * kernel.
 *
 * Example: forwardedRequestHeaders({ cookie: 'harness=...', range: 'bytes=0-9' })   // {range: ...}
 */
export function forwardedRequestHeaders(
  headers: Record<string, unknown> | undefined | null,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers || {})) {
    const name = k.toLowerCase()
    if (FORWARD_REQUEST.has(name) && typeof v === 'string') {
      out[name] = v
    }
  }
  return out
}
