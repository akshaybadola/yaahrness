/**
 * Turn errors into something a person can act on: the whole `cause` chain (Node's fetch hides the
 * real reason in `e.cause`), system details (code, syscall, address, port, host) and a hint for
 * common network, TLS, DNS, timeout and permission failures.
 *
 * Example:
 *   try { await fetch(url) } catch (e) { console.log(describeError(e).text) }
 *   // fetch failed
 *   //   caused by: ConnectTimeoutError: Connect Timeout Error (attempted address: api.x.com:443, timeout: 10000ms) [UND_ERR_CONNECT_TIMEOUT]
 *   //   hint: no TCP/TLS connection within the connect timeout: slow or blocked network, wrong endpoint, or a proxy is needed. Raise llm.connectTimeoutMs or set HTTPS_PROXY.
 */

/** Hints by error code (or name). */
const HINTS: Record<string, string> = {
  UND_ERR_CONNECT_TIMEOUT:
    'no TCP/TLS connection within the connect timeout: slow or blocked network, wrong endpoint, or a proxy is needed. Raise llm.connectTimeoutMs or set HTTPS_PROXY.',
  UND_ERR_HEADERS_TIMEOUT:
    'connected, but the server sent no response headers in time (overloaded or slow model start). Raise llm.headersTimeoutMs.',
  UND_ERR_BODY_TIMEOUT:
    'the response stream stalled longer than the body timeout. Raise llm.bodyTimeoutMs or check the network.',
  UND_ERR_SOCKET: 'the connection was closed by the other side or a middlebox mid-request.',
  ETIMEDOUT:
    'the operating system gave up connecting (packets dropped: firewall, VPN or a dead route).',
  ECONNREFUSED:
    'nothing listens at that address and port (wrong endpoint, service down, or port-forward not running).',
  ECONNRESET:
    'the connection was reset (proxy, firewall, or the server dropped it). Usually transient; retry.',
  EPIPE: 'wrote to a connection that was already closed.',
  ENOTFOUND: 'DNS lookup failed: check the host name in the endpoint, DNS, or VPN.',
  EAI_AGAIN: 'temporary DNS failure (network down or slow DNS). Retry.',
  EHOSTUNREACH: 'no route to the host (network or VPN down).',
  ENETUNREACH: 'the network is unreachable (offline?).',
  CERT_HAS_EXPIRED: 'the server certificate has expired.',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE:
    'TLS certificate not trusted (a corporate proxy re-signing traffic?). Set NODE_EXTRA_CA_CERTS to its CA bundle.',
  SELF_SIGNED_CERT_IN_CHAIN:
    'TLS certificate chain contains a self-signed certificate (intercepting proxy?). Set NODE_EXTRA_CA_CERTS.',
  DEPTH_ZERO_SELF_SIGNED_CERT:
    'the server uses a self-signed certificate. Set NODE_EXTRA_CA_CERTS.',
  ERR_TLS_CERT_ALTNAME_INVALID: 'the certificate does not match the host name in the endpoint.',
  ERR_ACCESS_DENIED:
    "blocked by Node's permission model (plugin host): declare the folder in capabilities.fs or grant it with plugins.grants.",
  TimeoutError: 'the operation hit its overall time limit.',
  AbortError: 'the operation was cancelled (Stop pressed, or a timeout aborted it).',
}

/** Fields worth showing from a system or undici error. */
const FIELDS = ['code', 'errno', 'syscall', 'address', 'port', 'hostname', 'host', 'path', 'status']

/** One error of a `cause` chain, with its system details. */
export interface ErrorItem {
  name: string
  message: string
  code?: string
  [k: string]: unknown
}

/** What `describeError` returns: one line, the full text, the chain, a hint and a code. */
export interface Described {
  message: string
  text: string
  chain: ErrorItem[]
  hint: string | null
  code: string | null
}

/**
 * Describe an error and its causes.
 */
export function describeError(e: unknown): Described {
  const chain: ErrorItem[] = []
  const seen = new Set<unknown>()
  let cur: any = e
  while (cur && !seen.has(cur) && chain.length < 8) {
    seen.add(cur)
    if (typeof cur !== 'object') {
      chain.push({ name: 'Error', message: String(cur) })
      break
    }
    const item: ErrorItem = { name: cur.name || 'Error', message: String(cur.message ?? cur) }
    for (const f of FIELDS) {
      if (cur[f] !== undefined && cur[f] !== null && cur[f] !== '') {
        item[f] = cur[f]
      }
    }
    chain.push(item)
    // AggregateError (happy-eyeballs tries several addresses): describe the first
    cur = cur.cause ?? (Array.isArray(cur.errors) ? cur.errors[0] : undefined)
  }
  const code = [...chain].reverse().find((c) => c.code)?.code || null
  const named = [...chain].reverse().find((c) => HINTS[c.name])?.name
  const hint = (code ? HINTS[code] : undefined) || (named ? HINTS[named] : undefined) || null
  /** One cause as a line: name, message, code and system details. */
  const detail = (c: ErrorItem) => {
    const extra = FIELDS.filter((f) => f !== 'code' && c[f] !== undefined).map(
      (f) => `${f}=${c[f]}`,
    )
    return `${c.name}: ${c.message}${c.code ? ` [${c.code}]` : ''}${extra.length ? ` (${extra.join(', ')})` : ''}`
  }
  const top = chain[0] || { name: 'Error', message: String(e) }
  const deepest = chain[chain.length - 1] ?? top
  const message =
    chain.length > 1 && deepest.message !== top.message
      ? `${top.message}: ${deepest.message}${code ? ` [${code}]` : ''}`
      : `${top.message}${code && !top.message.includes(code) ? ` [${code}]` : ''}`
  const lines = [detail(top), ...chain.slice(1).map((c) => `  caused by: ${detail(c)}`)]
  if (hint) {
    lines.push(`  hint: ${hint}`)
  }
  return { message, text: lines.join('\n'), chain, hint, code }
}

/**
 * Wrap an error with context while keeping the original as `cause`.
 *
 * Example: throw wrapError(e, `POST ${url} (model gpt-x)`)
 */
export function wrapError(
  e: unknown,
  context: string,
): Error & { code: string | null; status?: unknown } {
  const d = describeError(e)
  const err = new Error(`${context}: ${d.message}${d.hint ? ` — ${d.hint}` : ''}`, {
    cause: e,
  }) as Error & {
    code: string | null
    status?: unknown
  }
  err.code = d.code
  err.status = (e as { status?: unknown })?.status
  return err
}
