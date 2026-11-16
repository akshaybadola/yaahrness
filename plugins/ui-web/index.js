import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { sendJson } from '../../kernel/util.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DIST = path.resolve(HERE, '../../dist')
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.map': 'application/json' }

export default {
  setup(k) {
    // Standalone mode (node kernel/serve.js): serve the built app. Under `vite`/`vite preview` Vite serves it instead.
    k.http.mountRoot((req, res, next) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return next()
      const u = new URL(req.url, 'http://x')
      let p = path.normalize(decodeURIComponent(u.pathname)).replace(/^(\.\.[/\\])+/, '')
      let file = path.join(DIST, p)
      if (!file.startsWith(DIST)) return next()
      if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(DIST, 'index.html')
      if (!fs.existsSync(file)) { res.writeHead(503, { 'Content-Type': 'text/plain' }); return res.end('UI is not built. Run: npm run build') }
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': file.endsWith('.html') ? 'no-cache' : 'public, max-age=31536000, immutable' })
      fs.createReadStream(file).pipe(res)
    })

    // Old localStorage chats (and chat-ui JSON exports) -> sessions with real log events
    k.http.route('POST', '/import', async (req, res, { json }) => {
      const { conversations } = await json()
      if (!Array.isArray(conversations)) return sendJson(res, 400, { error: { message: 'conversations[] required' } })
      const ids = []
      for (const c of conversations) {
        if (!c || !Array.isArray(c.messages)) continue
        const s = k.log.create({ title: String(c.title || 'Imported chat').slice(0, 120) })
        const add = (kind, payload, actor) => k.log.append(s.id, kind, payload, { actor })
        for (const m of c.messages) {
          if (m.role === 'user') {
            const images = (m.images || []).filter((u) => typeof u === 'string' && u.startsWith('data:image/')).map((u) => k.log.blobs.putDataUrl(u))
            add('user', { text: m.content || '', ...(images.length ? { images } : {}), settings: { tools: 'off' }, imported: true }, 'user')
          } else if (m.role === 'assistant') {
            const calls = (m.toolCalls || []).map((t) => { let args = t.arguments; try { args = JSON.parse(t.arguments) } catch {} return { id: t.id, name: t.name, args } })
            add('assistant', { text: m.content || '', ...(m.reasoning ? { reasoning: m.reasoning } : {}), ...(calls.length ? { tool_calls: calls } : {}), ...(m.thinkingBlocks?.length ? { thinking_blocks: m.thinkingBlocks } : {}), imported: true }, 'agent')
            if (m.error) add('error', { message: m.error, where: 'imported' }, 'system')
          } else if (m.role === 'tool' && m.toolCallId) {
            add('tool_call', { call_id: m.toolCallId, name: m.name, args: m.args ?? {}, imported: true }, 'agent')
            const st = m.status
            add('tool_result', {
              call_id: m.toolCallId, ok: !m.isError && st !== 'error', content: m.content || '',
              data: { stdout: m.stdout || '', stderr: m.stderr || '', exitCode: m.exitCode ?? null, durationMs: m.durationMs ?? null, files: [] },
              ...(st === 'denied' ? { denied: true } : {}), ...(st === 'cancelled' ? { aborted: true } : {}), ...(st === 'interrupted' ? { interrupted: true } : {}),
            }, 'system')
          }
        }
        ids.push(s.id)
      }
      sendJson(res, 200, { ids })
    })
  },
}
