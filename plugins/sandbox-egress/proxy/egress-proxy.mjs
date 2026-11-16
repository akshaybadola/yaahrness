// Egress allowlist proxy. Runs INSIDE a container that is attached to both the sandbox's internal
// (no-gateway) network and a normal one; sandbox containers can reach nothing else.
//   - HTTP CONNECT (https) and absolute-URI HTTP requests
//   - Proxy-Authorization: Basic base64(<session>:<hmac(secret, session)>)  -> every request is attributable
//   - host must match the allowlist file; DNS is resolved HERE and the connection goes to the resolved IP
//     (no DNS from the sandbox, no rebinding); private/loopback/link-local/metadata addresses are refused
//   - one JSON log line per decision on stdout
// Env: EGRESS_SECRET (required), EGRESS_ALLOW_FILE (/etc/egress/allow.txt), EGRESS_PORT (3128), EGRESS_PORTS (80,443)
import http from 'node:http'
import net from 'node:net'
import dns from 'node:dns/promises'
import fs from 'node:fs'
import crypto from 'node:crypto'
import { isPrivateIp, matches, parseAllow } from './filter.mjs'

const SECRET = process.env.EGRESS_SECRET || ''
const ALLOW_FILE = process.env.EGRESS_ALLOW_FILE || '/etc/egress/allow.txt'
const PORT = Number(process.env.EGRESS_PORT) || 3128
const PORTS = new Set((process.env.EGRESS_PORTS || '80,443').split(',').map(Number))
const TEST_ALLOW_PRIVATE = process.env.EGRESS_TEST_ALLOW_PRIVATE === '1' // tests only; the plugin never sets it
const MAX_CONN = 256
if (!SECRET) { console.error('EGRESS_SECRET is required'); process.exit(2) }

export const tokenFor = (session) => crypto.createHmac('sha256', SECRET).update(session).digest('hex').slice(0, 32)
const log = (o) => console.log(JSON.stringify({ t: Math.floor(Date.now() / 1000), ...o }))

// ---- allowlist (reloaded when the file changes)
let allow = { mtime: 0, exact: new Set(), suffix: [] }
function loadAllow() {
  let st
  try { st = fs.statSync(ALLOW_FILE) } catch { return allow }
  if (st.mtimeMs === allow.mtime) return allow
  const parsed = parseAllow(fs.readFileSync(ALLOW_FILE, 'utf8'))
  return (allow = { mtime: st.mtimeMs, ...parsed })
}
export const isAllowedHost = (host) => matches(loadAllow(), host)

// ---- address filtering
async function resolvePublic(host) {
  if (net.isIP(host)) throw new Error('IP literals are not allowed')
  const addrs = await dns.lookup(host, { all: true })
  if (!addrs.length) throw new Error('no address')
  if (!TEST_ALLOW_PRIVATE && addrs.some((a) => isPrivateIp(a.address))) throw new Error('resolves to a private/internal address')
  return addrs[0]
}

function who(req) {
  const h = req.headers['proxy-authorization'] || ''
  const m = /^Basic (.+)$/i.exec(h)
  if (!m) return null
  const [session, token] = Buffer.from(m[1], 'base64').toString().split(':')
  if (!session || !token) return null
  const want = Buffer.from(tokenFor(session)), got = Buffer.from(token)
  return want.length === got.length && crypto.timingSafeEqual(want, got) ? session : null
}

// Returns {session, host, port, addr} or sends a refusal and returns null
async function admit(req, host, port, deny) {
  const session = who(req)
  const base = { method: req.method, host, port }
  if (!session) { log({ ...base, verdict: 'deny', reason: 'auth' }); deny(407, 'Proxy authentication required'); return null }
  if (!PORTS.has(port)) { log({ ...base, session, verdict: 'deny', reason: 'port' }); deny(403, `Port ${port} is not allowed`); return null }
  if (!isAllowedHost(host)) { log({ ...base, session, verdict: 'deny', reason: 'not-allowlisted' }); deny(403, `Host ${host} is not on the egress allowlist`); return null }
  try {
    const addr = await resolvePublic(host)
    log({ ...base, session, verdict: 'allow' })
    return { session, addr }
  } catch (e) { log({ ...base, session, verdict: 'deny', reason: e.message }); deny(403, e.message); return null }
}

let conns = 0
const server = http.createServer(async (req, res) => {
  let u
  try { u = new URL(req.url) } catch { res.writeHead(400); return res.end('absolute URI required') }
  if (u.protocol !== 'http:') { res.writeHead(400); return res.end('only http:// URIs; use CONNECT for https') }
  const port = Number(u.port) || 80
  const ok = await admit(req, u.hostname, port, (c, m) => { res.writeHead(c, c === 407 ? { 'Proxy-Authenticate': 'Basic realm="egress"' } : {}); res.end(m + '\n') })
  if (!ok) return
  const headers = { ...req.headers }
  delete headers['proxy-authorization']; delete headers['proxy-connection']
  const up = http.request({ host: ok.addr.address, port, method: req.method, path: u.pathname + u.search, headers: { ...headers, host: u.host } }, (r) => {
    res.writeHead(r.statusCode, r.headers); r.pipe(res)
  })
  up.setTimeout(60_000, () => up.destroy())
  up.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end() })
  req.pipe(up)
})

server.on('connect', async (req, client, head) => {
  const deny = (c, m) => { client.end(`HTTP/1.1 ${c} ${m}\r\n${c === 407 ? 'Proxy-Authenticate: Basic realm="egress"\r\n' : ''}Content-Length: 0\r\n\r\n`) }
  client.on('error', () => {})
  if (conns >= MAX_CONN) return deny(503, 'Too many connections')
  const m = /^(.+):(\d+)$/.exec(req.url || '')
  if (!m) return deny(400, 'Bad request')
  const ok = await admit(req, m[1], Number(m[2]), deny)
  if (!ok) return
  conns++
  const up = net.connect({ host: ok.addr.address, port: Number(m[2]) }, () => {
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    if (head?.length) up.write(head)
    up.pipe(client); client.pipe(up)
  })
  const end = () => { client.destroy(); up.destroy() }
  up.setTimeout(300_000, end); client.setTimeout(300_000, end)
  up.on('error', () => { deny(502, 'Bad gateway'); end() })
  up.on('close', () => { conns--; client.destroy() })
  client.on('close', () => up.destroy())
})

server.listen(PORT, process.env.EGRESS_HOST || '0.0.0.0', () => log({ event: 'listening', port: PORT }))
export { server }
