/**
 * Standalone server: the API at /api, plus whatever root handlers plugins mounted (the web UI).
 *
 * Example:
 *   PORT=8787 HOST=127.0.0.1 node kernel/serve.js
 *   curl http://127.0.0.1:8787/api/hello
 */
import http from 'node:http'
import { createHost } from './host.js'

// the host can restart the kernel in-process after configuration changes (/api/config/restart)
const host = await createHost({ root: process.cwd() })
const api = host.handler

/**
 * Answer 404 (used when neither the API nor a root handler took the request).
 *
 * @param {import('node:http').ServerResponse} res
 */
function notFound(res) {
  res.statusCode = 404
  res.end('Not found')
}

const server = http.createServer((req, res) => {
  if (req.url.startsWith('/api/') || req.url === '/api') {
    req.url = req.url.slice(4) || '/'
    return api(req, res, () => notFound(res))
  }
  let index = 0
  /**
   * Call the next root handler (the web UI), or 404 when there are no more.
   */
  function next() {
    const handler = host.rootHandlers[index]
    index += 1
    return handler ? handler(req, res, next) : notFound(res)
  }
  return next()
})

const port = Number(process.env.PORT) || 8787
const bind = process.env.HOST || '127.0.0.1'
server.listen(port, bind, () => console.log(`harness listening on http://${bind}:${port}`))

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    await host.stop()
    process.exit(0)
  })
}
