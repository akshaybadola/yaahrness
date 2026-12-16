/**
 * Standalone server: the API at /api, plus whatever root handlers plugins mounted (the web UI).
 * With `--socket <path>` (or HARNESS_SOCKET) it listens on a unix socket, mode 0600, and opens no
 * TCP port: how the multi-user gateway reaches each user's kernel (docs/MANAGED_MODE.md).
 *
 * Example:
 *   PORT=8787 HOST=127.0.0.1 node kernel/serve.ts
 *   curl http://127.0.0.1:8787/api/hello                       # {authenticated: false, ...}
 *   curl -H "x-harness-token: $(cat harness-data/api-token)" http://127.0.0.1:8787/api/sessions
 *   node kernel/serve.ts --socket /run/user/1000/harness/alice.sock
 *   curl --unix-socket /run/user/1000/harness/alice.sock http://localhost/api/hello
 */
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { createHost } from './host.ts'
import { setDefaultHeaders } from './headers.ts'

/** The unix socket to listen on: `--socket <path>` / `--socket=<path>`, else HARNESS_SOCKET. */
function socketPath(argv: string[]): string | null {
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i] ?? ''
    if (a === '--socket') {
      const p = argv[i + 1]
      if (!p) {
        throw new Error('--socket needs a path')
      }
      return path.resolve(p)
    }
    if (a.startsWith('--socket=')) {
      return path.resolve(a.slice('--socket='.length))
    }
  }
  const v = process.env.HARNESS_SOCKET?.trim()
  return v ? path.resolve(v) : null
}

/** Does a server answer on this unix socket? */
const answers = (p: string) =>
  new Promise<boolean>((resolve) => {
    const c = net.connect(p)
    c.once('connect', () => {
      c.destroy()
      resolve(true)
    })
    c.once('error', () => resolve(false))
  })

/**
 * Make room for the socket: a stale socket file (no server answers) is removed; a live one, or
 * anything else at that path, stops the server (never take over a path that is not ours).
 *
 * @throws {Error} when the path holds something other than a dead socket, or its folder is missing
 */
async function clearSocket(p: string) {
  if (!fs.existsSync(path.dirname(p))) {
    throw new Error(`socket folder ${path.dirname(p)} does not exist`)
  }
  let st: fs.Stats
  try {
    st = fs.lstatSync(p)
  } catch {
    return // ignore: nothing there
  }
  if (!st.isSocket()) {
    throw new Error(`${p} exists and is not a socket: refusing to replace it`)
  }
  if (await answers(p)) {
    throw new Error(`another server is listening on ${p}`)
  }
  fs.unlinkSync(p)
}

const socket = socketPath(process.argv.slice(2))

// the host can restart the kernel in-process after configuration changes (/api/config/restart)
const host = await createHost({ root: process.cwd() })
const api = host.handler

/**
 * Answer 404 (used when neither the API nor a root handler took the request).
 */
function notFound(res: any) {
  res.statusCode = 404
  res.end('Not found')
}

const server = http.createServer((req, res) => {
  const url = req.url ?? '/'
  if (url.startsWith('/api/') || url === '/api') {
    req.url = url.slice(4) || '/'
    return api(req, res, () => notFound(res))
  }
  setDefaultHeaders(res)
  let index = 0
  /** A root handler that throws or rejects answers 500; it must not end the server. */
  const failed = (e: unknown) => {
    console.error(`root handler failed for ${req.method} ${url}:`, e)
    if (!res.headersSent) {
      res.statusCode = 500
      res.end('Internal error')
    } else {
      res.destroy()
    }
  }
  /**
   * Call the next root handler (the web UI), or 404 when there are no more.
   */
  function next(): unknown {
    const handler = host.rootHandlers[index]
    index += 1
    if (!handler) {
      return notFound(res)
    }
    try {
      const r = handler(req, res, next)
      if (r && typeof (r as Promise<unknown>).then === 'function') {
        ;(r as Promise<unknown>).catch(failed)
      }
      return r
    } catch (e) {
      return failed(e)
    }
  }
  return next()
})

if (socket) {
  await clearSocket(socket)
  // created 0600 (umask while binding), then chmod in case the platform ignores the umask
  const old = process.umask(0o177)
  server.listen(socket, () => {
    process.umask(old)
    fs.chmodSync(socket, 0o600)
    console.log(`harness listening on unix:${socket} (no TCP port)`)
  })
  server.once('error', () => process.umask(old))
} else {
  const port = Number(process.env.PORT) || 8787
  const bind = process.env.HOST || '127.0.0.1'
  server.listen(port, bind, () => {
    const shown =
      bind === '0.0.0.0' || bind === '::' ? '127.0.0.1' : bind.includes(':') ? `[${bind}]` : bind
    const base = `http://${shown}:${port}`
    console.log(`harness listening on ${base}`)
    // the API token never leaves the server except through this link (and the 0600 token file)
    console.log(`open (one-time login link, valid 24 h): ${host.listening(base)}`)
    console.log('new link later: npm run login')
  })
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    await host.stop()
    if (socket) {
      try {
        fs.unlinkSync(socket)
      } catch {
        // ignore: already gone
      }
    }
    process.exit(0)
  })
}
