/**
 * Host-side egress proxy for plugin processes and plugin hosts. Each plugin gets proxy credentials
 * `<plugin id>:<hmac>` in `HTTPS_PROXY`/`HTTP_PROXY`; the proxy admits a request only when the host
 * matches the plugin's `capabilities.net` and resolves to a public address. Every decision goes
 * through the capability checker, so it shows up in GET /plugins/:id/capabilities.
 *
 * Without a network namespace a process can ignore the proxy variables: this enforces the declared
 * hosts for well-behaved clients (Python urllib/requests/httplib2 honour them) and records them; it
 * is not a sandbox. Private addresses are refused unless the plugin declares that host literally
 * (`"net": ["127.0.0.1"]`) or kernel config `capabilities.netAllowPrivate` is true (tests only).
 *
 * Example:
 *   const proxy = await startNetProxy(kernel)
 *   proxy.envFor('telegram')  // {HTTPS_PROXY: 'http://telegram:…@127.0.0.1:41234', ...}
 */
import http from 'node:http'
import net from 'node:net'
import dns from 'node:dns/promises'
import crypto from 'node:crypto'
import { declared } from './caps.js'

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
      (a === 192 && b === 168) ||
      a >= 224
    )
  }
  const v = ip.toLowerCase()
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v)
  if (mapped) {
    return isPrivateIp(mapped[1])
  }
  return v === '::' || v === '::1' || /^f[cd]/.test(v) || /^fe[89ab]/.test(v)
}

/**
 * Start the proxy on 127.0.0.1 (random port).
 *
 * @param {object} kernel
 * @returns {Promise<{port: number, envFor: (id: string) => object, close: () => Promise<void>}>}
 */
export async function startNetProxy(kernel) {
  const secret = crypto.randomBytes(32)
  /** Proxy password of a plugin. */
  const tokenFor = (id) => crypto.createHmac('sha256', secret).update(id).digest('hex')
  const allowPrivate = Boolean(kernel.config.capabilities?.netAllowPrivate)
  const plog = kernel.logger.scope('netproxy')

  /** The plugin a request authenticates as, or null. */
  const who = (req) => {
    const m = /^Basic\s+(.+)$/i.exec(req.headers['proxy-authorization'] || '')
    if (!m) {
      return null
    }
    const [id, token] = Buffer.from(m[1], 'base64').toString().split(':')
    const ok =
      typeof token === 'string' &&
      token.length === 64 &&
      crypto.timingSafeEqual(Buffer.from(tokenFor(id)), Buffer.from(token))
    return ok ? id : null
  }

  /** Check plugin, capability and address; returns the address to connect to. */
  const admit = async (req, host) => {
    let id = who(req)
    if (id?.startsWith('host:')) {
      // a shared plugin host: the first member whose declaration admits the host answers for it
      const members = kernel.hosts?.members(id.slice(5)) || []
      id =
        members.find((m) =>
          kernel.caps.allows(kernel.plugins.get(m)?.manifest || {}, 'net', host),
        ) || members[0]
    }
    const p = id && kernel.plugins.get(id)
    if (!p) {
      throw Object.assign(new Error('proxy authentication required'), { status: 407 })
    }
    try {
      kernel.caps.gate(id, p.manifest, 'net', host)
    } catch (e) {
      throw Object.assign(e, { status: 403 })
    }
    if (kernel.caps.allows(p.manifest, 'net', host) === null) {
      throw Object.assign(new Error(`${id} declares no capabilities.net`), { status: 403 })
    }
    // a loopback/private target is admitted when the plugin names it literally ("127.0.0.1",
    // "localhost"), e.g. an SSM port-forward; a glob never reaches private addresses
    const literal = (declared(p.manifest, 'net') || []).includes(host)
    const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true })
    const good = addrs.filter((a) => allowPrivate || literal || !isPrivateIp(a.address))
    if (!good.length) {
      throw Object.assign(new Error(`${host} resolves to a private address`), { status: 403 })
    }
    return good[0].address
  }

  const server = http.createServer(async (req, res) => {
    let url
    try {
      url = new URL(req.url)
    } catch {
      res.writeHead(400)
      return res.end('absolute URL required')
    }
    try {
      const address = await admit(req, url.hostname)
      const headers = { ...req.headers }
      delete headers['proxy-authorization']
      const up = http.request(
        {
          host: address,
          port: url.port || 80,
          method: req.method,
          path: url.pathname + url.search,
          headers: { ...headers, host: url.host },
        },
        (r) => {
          res.writeHead(r.statusCode, r.headers)
          r.pipe(res)
        },
      )
      up.on('error', (e) => {
        res.writeHead(502)
        res.end(e.message)
      })
      req.pipe(up)
    } catch (e) {
      kernel.logger
        .scope(e.plugin || 'netproxy')
        .warn('egress refused', { host: url.hostname, status: e.status || 502, reason: e.message })
      res.writeHead(e.status || 502)
      res.end(e.message)
    }
  })
  server.on('connect', async (req, sock, head) => {
    const [host, portText] = req.url.split(':')
    try {
      const address = await admit(req, host)
      plog.debug('proxy CONNECT', { host, port: portText, address })
      const up = net.connect({ host: address, port: Number(portText) || 443 }, () => {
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
      plog.warn('egress refused', { host, status: e.status || 502, reason: e.message })
      sock.end(`HTTP/1.1 ${e.status || 502} ${e.message}\r\n\r\n`)
    }
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  return {
    port,
    /** Proxy environment variables for one plugin. */
    envFor: (id) => {
      const u = `http://${id}:${tokenFor(id)}@127.0.0.1:${port}`
      return { HTTPS_PROXY: u, HTTP_PROXY: u, https_proxy: u, http_proxy: u, NO_PROXY: '' }
    },
    /** Stop listening. */
    close: () => new Promise((r) => server.close(() => r())),
  }
}
