/**
 * Browser sign-in for the kernel API. `GET /api/hello` no longer hands out the API token: a page
 * cannot tell a browser tab from any other local process (or a plugin reaching 127.0.0.1).
 *
 * - The token lives in `<home>/api-token` (0600; the harness home is 0700 and never mounted into
 *   plugins). It survives restarts, so a signed-in browser stays signed in.
 * - At start the server prints a one-time login URL `/api/login?code=...`. The code is
 *   `<expiry>.<nonce>.<hmac(token)>`: anyone who can read the token file can mint one
 *   (`npm run login`), nobody else can. Using it sets an HttpOnly, SameSite=Strict cookie that
 *   carries an HMAC of the token (cookieValue), never the token; a code works once per process.
 * - Programmatic clients (tests, scripts) send the token in `x-harness-token` as before.
 * - Delete the token file and restart to sign every browser out.
 *
 * Example:
 *   const auth = createAuth({ home })          // reads or creates <home>/api-token
 *   auth.loginUrl('http://127.0.0.1:8787')     // 'http://127.0.0.1:8787/api/login?code=...'
 *   auth.useCode(code)                         // true once, for a valid unexpired code
 *   auth.fromCookie(req)                       // true when the request carries the cookie
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { IncomingMessage } from 'node:http'

/** Most login-code nonces remembered as used (oldest dropped first; codes expire anyway). */
const MAX_USED = 10_000

export interface Auth {
  token: string
  cookie: string
  file: string | null
  newCode(opts?: { ttlMs?: number; now?: number }): string
  loginUrl(base: string, opts?: { ttlMs?: number; now?: number }): string
  useCode(code: string, now?: number): boolean
  fromCookie(req: Pick<IncomingMessage, 'headers'>): boolean
  setCookie(clear?: boolean): string
}

/** Name of the token file in the harness home. */
export const TOKEN_FILE = 'api-token'
/** How long a login code printed at start stays valid. */
export const LOGIN_TTL_MS = 24 * 3600_000
/** Lifetime of the browser cookie (the token itself persists across restarts). */
const COOKIE_MAX_AGE_S = 30 * 24 * 3600
const TOKEN_RE = /^[0-9a-f]{48}$/

/** A fresh random token (48 hex characters). */
export const newToken = (): string => crypto.randomBytes(24).toString('hex')

/**
 * Constant-time comparison of two strings.
 */
export function tokenMatches(expected: string, given: string | undefined | null): boolean {
  const a = Buffer.from(String(expected))
  const b = Buffer.from(String(given || ''))
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

/**
 * Read the token file, or create it. A file that others can read, or that does not hold a token,
 * is replaced (with a warning through `warn`).
 */
export function loadToken(home: string, warn: (line: string) => void = () => {}): string {
  const file = path.join(home, TOKEN_FILE)
  try {
    const st = fs.lstatSync(file)
    const mine = typeof process.getuid !== 'function' || st.uid === process.getuid()
    if (st.isFile() && mine && (st.mode & 0o077) === 0) {
      const t = fs.readFileSync(file, 'utf8').trim()
      if (TOKEN_RE.test(t)) {
        return t
      }
    }
    warn(`${file} is not a private token file (mode 0600, owned by you): replacing it`)
    fs.rmSync(file, { force: true })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw e
    }
  }
  const t = newToken()
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  // O_EXCL: never write through a symlink someone planted
  const fd = fs.openSync(
    file,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
    0o600,
  )
  try {
    fs.writeSync(fd, t + '\n')
  } finally {
    fs.closeSync(fd)
  }
  return t
}

/**
 * The session cookie's value: derived from the token (HMAC), not the token itself, so a cookie
 * that leaks (a request header logged or forwarded somewhere) is no API token for
 * `x-harness-token` or scripts (K-4). It stays valid across restarts, as the token does.
 */
export function cookieValue(token: string): string {
  return crypto.createHmac('sha256', token).update('harness browser cookie v1').digest('hex')
}

/**
 * Sign a login code for `token`.
 */
export function signLoginCode(
  token: string,
  { ttlMs = LOGIN_TTL_MS, now = Date.now() }: { ttlMs?: number; now?: number } = {},
): string {
  const exp = Math.floor((now + ttlMs) / 1000).toString(36)
  const nonce = crypto.randomBytes(12).toString('base64url')
  return `${exp}.${nonce}.${mac(token, exp, nonce)}`
}

/** MAC of a login code's expiry and nonce. */
function mac(token: string, exp: string, nonce: string): string {
  return crypto
    .createHmac('sha256', token)
    .update(`harness-login:${exp}:${nonce}`)
    .digest('base64url')
}

/**
 * Name of the session cookie: per harness home, so two harnesses on one host (cookies ignore the
 * port) do not overwrite each other.
 */
export const cookieName = (key: string): string =>
  `harness_${crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 10)}`

/**
 * Cookies of a request as an object.
 */
export function cookies(req: Pick<IncomingMessage, 'headers'>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=')
    if (i > 0) {
      out[part.slice(0, i).trim()] = part.slice(i + 1).trim()
    }
  }
  return out
}

/**
 * Create the sign-in state of one server process (shared by in-process kernel restarts).
 */
export function createAuth({
  home = null,
  token: given,
  warn,
}: { home?: string | null; token?: string; warn?: (line: string) => void } = {}): Auth {
  const token = given || (home ? loadToken(home, warn) : newToken())
  const used = new Set<string>() // nonces of login codes already exchanged (this process)
  return {
    token,
    cookie: cookieName(home || token),
    file: home ? path.join(home, TOKEN_FILE) : null,

    /** A new one-time login code. */
    newCode: (opts) => signLoginCode(token, opts),

    /** Login URL for a server base URL such as "http://127.0.0.1:8787". */
    loginUrl(base: string, opts?: { ttlMs?: number; now?: number }) {
      return `${String(base).replace(/\/+$/, '')}/api/login?code=${signLoginCode(token, opts)}`
    },

    /**
     * Check and consume a login code.
     */
    useCode(code: string, now: number = Date.now()) {
      const [exp, nonce, m] = String(code || '').split('.')
      if (!exp || !nonce || !m || !tokenMatches(mac(token, exp, nonce), m)) {
        return false
      }
      if (parseInt(exp, 36) * 1000 < now || used.has(nonce)) {
        return false
      }
      used.add(nonce)
      if (used.size > MAX_USED) {
        // a Set iterates in insertion order: drop the oldest nonce
        used.delete(used.values().next().value as string)
      }
      return true
    },

    /** Does the request carry the session cookie? */
    fromCookie: (req: Pick<IncomingMessage, 'headers'>) =>
      tokenMatches(cookieValue(token), cookies(req)[cookieName(home || token)]),

    /** Set-Cookie value that signs a browser in (`clear`: signs it out). */
    setCookie(clear: boolean = false) {
      const v = clear ? '' : cookieValue(token)
      const age = clear ? 0 : COOKIE_MAX_AGE_S
      return `${cookieName(home || token)}=${v}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=${age}`
    },
  }
}
