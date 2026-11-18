/**
 * The egress allowlist proxy, one instance per session.
 *
 * It is a plain Node http.Server speaking the HTTP proxy protocol (CONNECT for https, absolute-URI
 * requests for http). The sandbox container never talks to it over the network: the plugin listens on
 * a per-session unix socket that is bind-mounted into the container, so the *socket* identifies the
 * session and no credentials are needed.
 *
 * Every request is checked: port allowed, host on the allowlist, host resolves to a public address
 * (DNS is resolved HERE and the connection goes to the resolved address). Each decision is reported
 * through `onDecision` so the plugin can log it.
 *
 * Example:
 *   const server = createEgressProxy({
 *     session: 's1',
 *     isAllowed: (host) => host === 'pypi.org',
 *     onDecision: (d) => console.log(d), // { session, method, host, port, verdict, reason? }
 *   })
 *   server.listen('/tmp/s1.sock')
 *   // curl --unix-socket is not a proxy option; use the forwarder or `http.request({socketPath, method:'CONNECT'})`
 */
import dns from 'node:dns/promises'
import http from 'node:http'
import net from 'node:net'
import { connectAny, isPrivateIp } from './filter.js'

const DEFAULT_PORTS = [80, 443]
const MAX_CONNECTIONS = 64
const TUNNEL_IDLE_MS = 300_000
const HTTP_TIMEOUT_MS = 60_000

/**
 * Create the proxy server for one session (not listening yet).
 *
 * @param {object} options
 * @param {string} options.session  session id, copied into every decision
 * @param {(host: string) => boolean} options.isAllowed  allowlist check
 * @param {(decision: object) => void} [options.onDecision]  called for every allow/deny
 * @param {number[]} [options.ports]  destination ports that may be used (default 80 and 443)
 * @param {boolean} [options.allowPrivate]  TESTS ONLY: permit private/loopback targets
 * @returns {http.Server}
 */
export function createEgressProxy(options) {
  const { session, isAllowed, onDecision = () => {}, allowPrivate = false } = options
  const ports = new Set(options.ports || DEFAULT_PORTS)
  let openTunnels = 0

  /**
   * Decide whether a request may go out. Reports the decision and returns the validated addresses,
   * or answers the client with a refusal and returns null.
   *
   * @param {string} method  "CONNECT" or the HTTP method
   * @param {string} host
   * @param {number} port
   * @param {(status: number, message: string) => void} refuse  sends the refusal to the client
   * @returns {Promise<{address: string}[] | null>}
   */
  async function admit(method, host, port, refuse) {
    const base = { session, method, host, port }
    if (!ports.has(port)) {
      onDecision({ ...base, verdict: 'deny', reason: 'port' })
      refuse(403, `Port ${port} is not allowed`)
      return null
    }
    if (!isAllowed(host)) {
      onDecision({ ...base, verdict: 'deny', reason: 'not-allowlisted' })
      refuse(403, `Host ${host} is not on the egress allowlist`)
      return null
    }
    try {
      const addrs = await resolvePublic(host, allowPrivate)
      onDecision({ ...base, verdict: 'allow' })
      return addrs
    } catch (error) {
      onDecision({ ...base, verdict: 'deny', reason: error.message })
      refuse(403, error.message)
      return null
    }
  }

  /**
   * Handle a plain http:// request given in absolute-URI form ("GET http://host/path").
   *
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  async function handleHttp(req, res) {
    const target = parseHttpTarget(req.url)
    if (target.error) {
      res.writeHead(400)
      res.end(`${target.error}\n`)
      return
    }
    /** Answer the HTTP client with a refusal. */
    const refuse = (status, message) => {
      res.writeHead(status)
      res.end(`${message}\n`)
    }
    const addrs = await admit(req.method, target.hostname, target.port, refuse)
    if (!addrs) {
      return
    }
    let socket
    try {
      socket = await connectAny(addrs, target.port)
    } catch {
      refuse(502, 'upstream unreachable')
      return
    }
    forwardRequest(req, res, socket, target)
  }

  /**
   * Handle CONNECT host:port (https tunnels): validate, connect, then pipe bytes both ways.
   *
   * @param {http.IncomingMessage} req
   * @param {net.Socket} client  the raw client socket
   * @param {Buffer} head  bytes already read after the CONNECT line
   */
  async function handleConnect(req, client, head) {
    /** Answer the CONNECT client with a refusal and close. */
    const refuse = (status, message) => {
      client.end(`HTTP/1.1 ${status} ${message}\r\nContent-Length: 0\r\n\r\n`)
    }
    client.on('error', () => {})
    if (openTunnels >= MAX_CONNECTIONS) {
      refuse(503, 'Too many connections')
      return
    }
    const match = /^(.+):(\d+)$/.exec(req.url || '')
    if (!match) {
      refuse(400, 'Bad request')
      return
    }
    const host = match[1]
    const port = Number(match[2])
    const addrs = await admit('CONNECT', host, port, refuse)
    if (!addrs) {
      return
    }
    let upstream
    try {
      upstream = await connectAny(addrs, port)
    } catch {
      refuse(502, 'Bad gateway')
      return
    }
    openTunnels += 1
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    if (head && head.length) {
      upstream.write(head)
    }
    pipeTunnel(client, upstream, () => {
      openTunnels -= 1
    })
  }

  const server = http.createServer((req, res) => {
    handleHttp(req, res).catch(() => res.destroy())
  })
  server.on('connect', (req, client, head) => {
    handleConnect(req, client, head).catch(() => client.destroy())
  })
  return server
}

/**
 * Resolve a host and make sure every address is public.
 *
 * @param {string} host
 * @param {boolean} allowPrivate  tests only
 * @returns {Promise<{address: string, family: number}[]>}  all addresses, to be tried in order
 * @throws {Error} for IP literals, unresolvable names and names that resolve to internal addresses
 */
export async function resolvePublic(host, allowPrivate = false) {
  if (net.isIP(host)) {
    throw new Error('IP literals are not allowed')
  }
  const addrs = await dns.lookup(host, { all: true })
  if (!addrs.length) {
    throw new Error('no address')
  }
  if (!allowPrivate && addrs.some((a) => isPrivateIp(a.address))) {
    throw new Error('resolves to a private/internal address')
  }
  return addrs
}

/**
 * Parse the target of an absolute-URI proxy request.
 *
 * @param {string} rawUrl  e.g. "http://example.com:8080/a?b=1"
 * @returns {{error: string} | {url: URL, hostname: string, port: number}}
 */
function parseHttpTarget(rawUrl) {
  let url
  try {
    url = new URL(rawUrl)
  } catch {
    return { error: 'absolute URI required' }
  }
  if (url.protocol !== 'http:') {
    return { error: 'only http:// URIs; use CONNECT for https' }
  }
  return { url, hostname: url.hostname, port: Number(url.port) || 80 }
}

/**
 * Send the client's request over an already connected upstream socket and stream the answer back.
 * A fresh agent per request means sockets are never reused across hosts.
 *
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {net.Socket} socket  connected to the validated upstream address
 * @param {{url: URL}} target
 */
function forwardRequest(req, res, socket, target) {
  const headers = { ...req.headers, host: target.url.host }
  delete headers['proxy-authorization']
  delete headers['proxy-connection']
  const agent = new http.Agent({ keepAlive: false })
  agent.createConnection = () => socket
  const path = target.url.pathname + target.url.search
  const upstream = http.request({ agent, method: req.method, path, headers }, (answer) => {
    res.writeHead(answer.statusCode, answer.headers)
    answer.pipe(res)
  })
  upstream.setTimeout(HTTP_TIMEOUT_MS, () => upstream.destroy())
  upstream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(502)
    }
    res.end()
  })
  req.pipe(upstream)
}

/**
 * Pipe two sockets together until either side closes or the tunnel is idle for too long.
 *
 * @param {net.Socket} client
 * @param {net.Socket} upstream
 * @param {() => void} onClosed  called once when the upstream side is gone
 */
function pipeTunnel(client, upstream, onClosed) {
  /** Tear down both sides of the tunnel. */
  const closeBoth = () => {
    client.destroy()
    upstream.destroy()
  }
  upstream.pipe(client)
  client.pipe(upstream)
  upstream.setTimeout(TUNNEL_IDLE_MS, closeBoth)
  client.setTimeout(TUNNEL_IDLE_MS, closeBoth)
  upstream.on('error', closeBoth)
  upstream.on('close', () => {
    onClosed()
    client.destroy()
  })
  client.on('close', () => upstream.destroy())
}
