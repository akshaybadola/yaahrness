/**
 * Host-side egress proxy for plugin processes and plugin hosts. Each plugin gets proxy credentials
 * `<plugin id>:<hmac>` in `HTTPS_PROXY`/`HTTP_PROXY`; the proxy admits a request only when the host
 * matches the plugin's `capabilities.net` and resolves to a public address. Every decision goes
 * through the capability checker, so it shows up in GET /plugins/:id/capabilities.
 *
 * Without a network namespace a process can ignore the proxy variables: this enforces the declared
 * hosts for well-behaved clients (Python urllib/requests/httplib2 honour them) and records them; it
 * is not a sandbox. Private addresses are refused unless the plugin declares that host and port
 * literally (`"net": ["127.0.0.1:8001"]`; a bare `"127.0.0.1"` no longer reaches loopback) or
 * kernel config `capabilities.netAllowPrivate` is true (tests only). The harness's own API ports
 * (and this proxy's) are refused on every local address whatever is declared.
 *
 * A `net` entry may carry a port: `"api.example.com:443"` admits that port only; an entry without
 * one admits any port of a public host.
 *
 * Example:
 *   const proxy = await startNetProxy(kernel)
 *   proxy.envFor('telegram')  // {HTTPS_PROXY: 'http://telegram:…@127.0.0.1:41234', ...}
 */
import http from 'node:http'
import net from 'node:net'
import dns from 'node:dns/promises'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { declared, globRe } from './caps.ts'
import type { CapManifest } from './caps.ts'

/** The kernel parts the proxy uses. */
export interface ProxyKernel {
  config: { capabilities?: { netAllowPrivate?: unknown } }
  logger: {
    scope(id: string): { debug(m: string, f?: object): void; warn(m: string, f?: object): void }
  }
  hosts?: { members(group: string): string[] }
  plugins: { get(id: string): { manifest?: CapManifest & { id?: string } } | undefined }
  caps: {
    allows(manifest: CapManifest, cap: string, value?: string): boolean | null
    gate(id: string, manifest: CapManifest, cap: string, value?: string): void
  }
  listenPorts?: () => number[]
}

export interface NetProxy {
  port: number
  /** A Unix socket the same proxy listens on: the only way into it from a plugin's own network namespace */
  socket: string
  /** Proxy variables for one plugin; `port` is where the plugin reaches it (the in-sandbox forwarder) */
  envFor(id: string, port?: number): Record<string, string>
  close(): Promise<void>
}

/** An error carrying the HTTP status the proxy answers with. */
const refuse = (message: string, status: number): Error & { status: number } =>
  Object.assign(new Error(message), { status })
/** HTTP status for a failed connect (502 unless the error carries one). */
const statusOf = (e: unknown): number => Number((e as { status?: unknown })?.status) || 502
/** The message of any thrown value. */
const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/**
 * Split a `net` entry into host glob and port ("*" or none: any port).
 */
export function parseNetEntry(entry: string): { host: string; port: number | null } {
  const e = String(entry)
  const m = /^\[([^\]]+)\](?::(\d+|\*))?$/.exec(e) || /^([^:]+)(?::(\d+|\*))?$/.exec(e)
  if (!m || m[1] === undefined) {
    return { host: e, port: null }
  }
  return { host: m[1], port: m[2] && m[2] !== '*' ? Number(m[2]) : null }
}

/** Addresses of this machine (a request to one of them reaches local servers). */
function localAddresses(): Set<string> {
  const out = new Set(['127.0.0.1', '::1', '0.0.0.0', '::'])
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      out.add(a.address)
    }
  }
  return out
}

/**
 * The 16 bytes of an IPv6 address (any textual form: `::`, embedded IPv4, zone id), or null.
 */
export function ipv6Bytes(ip: string): Uint8Array | null {
  let v = ip.toLowerCase().replace(/%.*$/, '')
  // embedded IPv4 in the last 32 bits ("::ffff:127.0.0.1", "64:ff9b::10.0.0.1")
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(v)
  if (tail?.[1]) {
    if (!net.isIPv4(tail[1])) {
      return null
    }
    const [a, b, c, d] = tail[1].split('.').map(Number) as [number, number, number, number]
    v =
      v.slice(0, -tail[1].length) + ((a << 8) | b).toString(16) + ':' + ((c << 8) | d).toString(16)
  }
  const halves = v.split('::')
  if (halves.length > 2) {
    return null
  }
  const head = halves[0] ? halves[0].split(':') : []
  const rest = halves.length === 2 ? (halves[1] ? halves[1].split(':') : []) : []
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) {
    return null
  }
  const groups = [...head, ...Array(fill).fill('0'), ...rest]
  if (groups.length !== 8) {
    return null
  }
  const out = new Uint8Array(16)
  for (let i = 0; i < 8; i++) {
    const g = groups[i] as string
    if (!/^[0-9a-f]{1,4}$/.test(g)) {
      return null
    }
    const n = parseInt(g, 16)
    out[2 * i] = n >> 8
    out[2 * i + 1] = n & 0xff
  }
  return out
}

/**
 * The IPv4 address an IPv6 address stands for, if it embeds one that routes to it: IPv4-mapped
 * (::ffff:a.b.c.d, any notation), IPv4-compatible (::a.b.c.d), NAT64 (64:ff9b::/96) and 6to4
 * (2002:aabb:ccdd::/48).
 */
function embeddedIpv4(b: Uint8Array): string | null {
  const zero = (from: number, to: number) => b.slice(from, to).every((x) => x === 0)
  const v4 = (o: number) => `${b[o]}.${b[o + 1]}.${b[o + 2]}.${b[o + 3]}`
  if (zero(0, 10) && b[10] === 0xff && b[11] === 0xff) {
    return v4(12) // mapped
  }
  if (zero(0, 12) && !(zero(12, 15) && (b[15] === 0 || b[15] === 1))) {
    return v4(12) // compatible
  }
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zero(4, 12)) {
    return v4(12) // NAT64
  }
  if (b[0] === 0x20 && b[1] === 0x02) {
    return v4(2) // 6to4
  }
  return null
}

/** True for loopback, private, link-local, multicast and other non-public addresses. */
export function isPrivateIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a = 0, b = 0] = ip.split('.').map(Number)
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    )
  }
  const bytes = ipv6Bytes(ip)
  if (!bytes) {
    return true // not an address we understand: treat as private (fail closed)
  }
  const v4 = embeddedIpv4(bytes)
  if (v4) {
    return isPrivateIp(v4)
  }
  const [b0 = 0, b1 = 0] = bytes
  const unspecOrLoop =
    bytes.slice(0, 15).every((x) => x === 0) && (bytes[15] === 0 || bytes[15] === 1)
  return (
    unspecOrLoop ||
    (b0 & 0xfe) === 0xfc || // fc00::/7 unique local
    (b0 === 0xfe && (b1 & 0xc0) === 0x80) || // fe80::/10 link-local
    (b0 === 0xfe && (b1 & 0xc0) === 0xc0) || // fec0::/10 site-local (deprecated)
    b0 === 0xff // multicast
  )
}

/** Canonical form for comparing addresses (IPv6 written however; embedded IPv4 unwrapped). */
export function canonicalIp(ip: string): string {
  if (net.isIPv4(ip)) {
    return ip
  }
  const b = ipv6Bytes(ip)
  if (!b) {
    return ip
  }
  const v4 = embeddedIpv4(b)
  if (v4) {
    return v4
  }
  const g: string[] = []
  for (let i = 0; i < 16; i += 2) {
    g.push((((b[i] ?? 0) << 8) | (b[i + 1] ?? 0)).toString(16))
  }
  return g.join(':')
}

/**
 * Start the proxy on 127.0.0.1 (random port) and on a Unix socket in a private folder (0700). The
 * socket is what a plugin without the host network reaches (kernel/netshim.ts forwards to it); the
 * request is judged the same way, by the credentials in `Proxy-Authorization`.
 */
export async function startNetProxy(kernel: ProxyKernel): Promise<NetProxy> {
  const secret = crypto.randomBytes(32)
  /** Proxy password of a plugin. */
  const tokenFor = (id: string) => crypto.createHmac('sha256', secret).update(id).digest('hex')
  const allowPrivate = Boolean(kernel.config.capabilities?.netAllowPrivate)
  const plog = kernel.logger.scope('netproxy')

  /** The plugin a request authenticates as, or null. */
  const who = (req: IncomingMessage): string | null => {
    const m = /^Basic\s+(.+)$/i.exec(req.headers['proxy-authorization'] || '')
    if (!m?.[1]) {
      return null
    }
    // the token (hex) is after the LAST colon: a host group's id ("host:<group>") has one too
    const cred = Buffer.from(m[1], 'base64').toString()
    const at = cred.lastIndexOf(':')
    if (at <= 0) {
      return null
    }
    let id = cred.slice(0, at)
    const token = cred.slice(at + 1)
    try {
      id = decodeURIComponent(id) // clients that send the userinfo as written in the URL
    } catch {
      return null // ignore: a malformed escape is no valid id
    }
    const ok =
      token.length === 64 && crypto.timingSafeEqual(Buffer.from(tokenFor(id)), Buffer.from(token))
    return ok ? id : null
  }

  /**
   * Check plugin, capability, port and address; returns the address to connect to.
   */
  const admit = async (req: IncomingMessage, host: string, port: number): Promise<string> => {
    let id = who(req)
    if (id?.startsWith('host:')) {
      // a shared plugin host: the first member whose declaration admits the host answers for it
      const members = kernel.hosts?.members(id.slice(5)) || []
      id =
        members.find((m) =>
          kernel.caps.allows(kernel.plugins.get(m)?.manifest || {}, 'net', host),
        ) ||
        members[0] ||
        null
    }
    const manifest = id ? kernel.plugins.get(id)?.manifest : undefined
    if (!id || !manifest) {
      throw refuse('proxy authentication required', 407)
    }
    try {
      kernel.caps.gate(id, manifest, 'net', host)
    } catch (e) {
      throw refuse(messageOf(e), 403)
    }
    if (kernel.caps.allows(manifest, 'net', host) === null) {
      throw refuse(`${id} declares no capabilities.net`, 403)
    }
    const d = declared(manifest, 'net')
    const entries = (Array.isArray(d) ? d : []).map(parseNetEntry)
    const matching = entries.filter((e) => globRe(e.host).test(host))
    if (!matching.some((e) => e.port === null || e.port === port)) {
      throw refuse(`${id} does not declare port ${port} of ${host}`, 403)
    }
    // a loopback/private target is admitted when the plugin names host AND port literally
    // ("127.0.0.1:8001", e.g. an SSM port-forward); a glob or a bare host never reaches one
    const literal = entries.some((e) => e.host === host && e.port === port)
    const addrs: Array<{ address: string }> = net.isIP(host)
      ? [{ address: host }]
      : await dns.lookup(host, { all: true })
    const local = new Set([...localAddresses()].map(canonicalIp))
    const own = new Set<number>([...(kernel.listenPorts?.() || []), listenPort()])
    // the harness API itself: never, whatever is declared (finding B in the security review);
    // compared canonically, so "::ffff:7f00:1" is 127.0.0.1
    if (
      own.has(port) &&
      addrs.some((a) => local.has(canonicalIp(a.address)) || isPrivateIp(a.address))
    ) {
      throw refuse(`port ${port} on this machine is the harness itself`, 403)
    }
    const good = addrs.filter((a) => allowPrivate || literal || !isPrivateIp(a.address))
    if (!good.length) {
      const hint =
        entries.some((e) => e.host === host && e.port === null) &&
        addrs.some((a) => isPrivateIp(a.address))
          ? ` (declare "${host}:${port}" to reach it)`
          : ''
      throw refuse(`${host} resolves to a private address${hint}`, 403)
    }
    return good[0]!.address
  }
  /** Port this proxy listens on (0 before listen). */
  const listenPort = (): number => {
    const a = server.address()
    return a && typeof a === 'object' ? a.port : 0
  }

  const server = http.createServer(async (req, res) => {
    let url: URL
    try {
      url = new URL(req.url ?? '')
    } catch {
      res.writeHead(400)
      return res.end('absolute URL required')
    }
    try {
      const port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80)
      const address = await admit(req, url.hostname.replace(/^\[|\]$/g, ''), port)
      const headers: Record<string, unknown> = { ...req.headers }
      delete headers['proxy-authorization']
      const up = http.request(
        {
          host: address,
          port,
          method: req.method,
          path: url.pathname + url.search,
          headers: { ...headers, host: url.host } as http.OutgoingHttpHeaders,
        },
        (r) => {
          res.writeHead(r.statusCode ?? 502, r.headers)
          r.pipe(res)
        },
      )
      up.on('error', (e) => {
        res.writeHead(502)
        res.end(e.message)
      })
      req.pipe(up)
    } catch (e) {
      plog.warn('egress refused', { host: url.hostname, status: statusOf(e), reason: messageOf(e) })
      res.writeHead(statusOf(e))
      res.end(messageOf(e))
    }
  })
  server.on('connect', async (req: IncomingMessage, sock: Duplex, head: Buffer) => {
    const { host, port: given } = parseNetEntry(req.url ?? '')
    const port = given || 443
    try {
      const address = await admit(req, host, port)
      plog.debug('proxy CONNECT', { host, port, address })
      const up = net.connect({ host: address, port }, () => {
        sock.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head?.length) {
          up.write(head)
        }
        up.pipe(sock)
        sock.pipe(up)
      })
      up.on('error', () => sock.destroy())
      sock.on('error', () => up.destroy())
    } catch (e) {
      plog.warn('egress refused', { host, status: statusOf(e), reason: messageOf(e) })
      // the reason goes into a status line: no CR/LF from a message may split it
      sock.end(`HTTP/1.1 ${statusOf(e)} ${messageOf(e).replace(/[\r\n]+/g, ' ')}\r\n\r\n`)
    }
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const port = listenPort()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hnp-'))
  const socket = path.join(dir, 'p.sock')
  const unix = net.createServer((c) => server.emit('connection', c))
  await new Promise<void>((r) => unix.listen(socket, () => r()))
  fs.chmodSync(socket, 0o600)
  return {
    port,
    socket,
    /** Proxy environment variables for one plugin. */
    envFor: (id: string, at = port) => {
      // percent-encode the id: "host:<group>" would otherwise end the username at its colon
      const u = `http://${encodeURIComponent(id)}:${tokenFor(id)}@127.0.0.1:${at}`
      return { HTTPS_PROXY: u, HTTP_PROXY: u, https_proxy: u, http_proxy: u, NO_PROXY: '' }
    },
    /** Stop listening and remove the socket. */
    close: async () => {
      unix.close()
      fs.rmSync(dir, { recursive: true, force: true })
      await new Promise<void>((r) => server.close(() => r()))
    },
  }
}
