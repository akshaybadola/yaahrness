// Standalone server: API at /api, plus whatever root handlers plugins mounted (the web UI).
//   node kernel/serve.js            (PORT=8787 HOST=127.0.0.1)
import http from 'node:http'
import { createKernel } from './index.js'

const kernel = await createKernel({ root: process.cwd() })
const api = kernel.handler
const server = http.createServer((req, res) => {
  const notFound = () => { res.statusCode = 404; res.end('Not found') }
  if (req.url.startsWith('/api/') || req.url === '/api') { req.url = req.url.slice(4) || '/'; return api(req, res, notFound) }
  let i = 0
  const next = () => (kernel.rootHandlers[i] ? kernel.rootHandlers[i++](req, res, next) : notFound())
  next()
})
const port = Number(process.env.PORT) || 8787
const host = process.env.HOST || '127.0.0.1'
server.listen(port, host, () => console.log(`harness listening on http://${host}:${port}`))
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => { await kernel.stop(); process.exit(0) })
