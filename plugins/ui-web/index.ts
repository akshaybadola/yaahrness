/**
 * ui-web plugin: serves the built web app (standalone mode) and imports old chats.
 *
 * Example:
 *   node kernel/serve.js                         # GET / serves dist/index.html
 *   POST /api/ui-web/import {"conversations":[{"title":"Old","messages":[{"role":"user","content":"hi"}]}]}
 *     -> { ids: ["<new session id>"] }
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { sendJson } from '../../kernel/util.ts'
import type { PluginApi } from '../../sdk/types.ts'

/* eslint-disable @typescript-eslint/no-explicit-any -- imported chats are untrusted JSON */

/** A chat to import (a localStorage chat or a chat-ui JSON export). */
interface Conversation {
  title?: unknown
  messages: any[]
}

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_DIST = path.resolve(HERE, '../../dist')
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.map': 'application/json',
}

/**
 * Import one old chat (a localStorage chat or chat-ui JSON export) as a session with real events.
 */
function importConversation(k: PluginApi<{ dist?: string }>, conversation: Conversation): string {
  const session = k.log.create({
    title: String(conversation.title || 'Imported chat').slice(0, 120),
  })

  /** Append one event to the new session. */
  const add = (kind: string, payload: object, actor: string) =>
    k.log.append(session.id, kind, payload, { actor })

  for (const message of conversation.messages) {
    if (message.role === 'user') {
      const images = (message.images || [])
        .filter(
          (url: unknown): url is string => typeof url === 'string' && url.startsWith('data:image/'),
        )
        .map((url: string) => k.log.blobs.putDataUrl(url))
      const payload = {
        text: message.content || '',
        ...(images.length ? { images } : {}),
        settings: { tools: 'off' },
        imported: true,
      }
      add('user', payload, 'user')
    } else if (message.role === 'assistant') {
      const calls = (message.toolCalls || []).map((call: any) => {
        let args = call.arguments
        try {
          args = JSON.parse(call.arguments)
        } catch {
          // keep the raw string
        }
        return { id: call.id, name: call.name, args }
      })
      const payload = {
        text: message.content || '',
        ...(message.reasoning ? { reasoning: message.reasoning } : {}),
        ...(calls.length ? { tool_calls: calls } : {}),
        ...(message.thinkingBlocks?.length ? { thinking_blocks: message.thinkingBlocks } : {}),
        imported: true,
      }
      add('assistant', payload, 'agent')
      if (message.error) {
        add('error', { message: message.error, where: 'imported' }, 'system')
      }
    } else if (message.role === 'tool' && message.toolCallId) {
      const call = {
        call_id: message.toolCallId,
        name: message.name,
        args: message.args ?? {},
        imported: true,
      }
      add('tool_call', call, 'agent')
      const status = message.status
      const result = {
        call_id: message.toolCallId,
        ok: !message.isError && status !== 'error',
        content: message.content || '',
        data: {
          stdout: message.stdout || '',
          stderr: message.stderr || '',
          exitCode: message.exitCode ?? null,
          durationMs: message.durationMs ?? null,
          files: [],
        },
        ...(status === 'denied' ? { denied: true } : {}),
        ...(status === 'cancelled' ? { aborted: true } : {}),
        ...(status === 'interrupted' ? { interrupted: true } : {}),
      }
      add('tool_result', result, 'system')
    }
  }
  return session.id
}

export default {
  /**
   * Plugin entry point: mounts the web app at "/" and registers the import route.
   */
  setup(k: PluginApi<{ dist?: string }>) {
    // config `dist`: serve another build of the UI (relative to the project root)
    const DIST = k.config?.dist ? path.resolve(k.root, k.config.dist) : DEFAULT_DIST
    k.settings.effective(() => ({ dist: DIST }))
    // Standalone mode (node kernel/serve.js): serve the built app. Under `vite`/`vite preview` Vite serves it instead.
    k.http.mountRoot((req, res, next) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return next()
      }
      const url = new URL(req.url ?? '/', 'http://x')
      let decoded
      try {
        decoded = decodeURIComponent(url.pathname)
      } catch {
        // a malformed %-escape: threw out of the request handler and ended the server
        res.writeHead(400, { 'Content-Type': 'text/plain' })
        return res.end('Bad path')
      }
      const relative = path.normalize(decoded).replace(/^(\.\.[/\\])+/, '')
      let file = path.join(DIST, relative)
      if (file !== DIST && !file.startsWith(DIST + path.sep)) {
        return next()
      }
      if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        file = path.join(DIST, 'index.html')
      }
      if (!fs.existsSync(file)) {
        res.writeHead(503, { 'Content-Type': 'text/plain' })
        return res.end('UI is not built. Run: npm run build')
      }
      res.writeHead(200, {
        'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream',
        'Cache-Control': file.endsWith('.html')
          ? 'no-cache'
          : 'public, max-age=31536000, immutable',
      })
      fs.createReadStream(file).pipe(res)
    })

    // GET ?q=terms&limit=N -> {results:[{id, title, updated, hits:[{seq, kind, snippet}]}]}
    // every term must occur (case-insensitive) in the title or in one message; forks are searched
    // only in their own events, so a shared prefix is reported once (in the original session)
    k.http.route(
      'GET',
      '/search',
      (req, res, { query }) => {
        const terms = String(query.get('q') || '')
          .toLowerCase()
          .split(/\s+/)
          .filter(Boolean)
          .slice(0, 8)
        const limit = Math.min(Number(query.get('limit')) || 30, 100)
        if (!terms.length) {
          return sendJson(res, 200, { results: [] })
        }
        const has = (t: string) => terms.every((w) => t.includes(w))
        const results: Array<{ id: string; title: unknown; updated: unknown; hits: unknown[] }> = []
        for (const s of k.log.list()) {
          const hits: Array<{ seq: number; kind: string; snippet: string }> = []
          for (const e of k.log.read(s.id, { kinds: ['user', 'assistant'] })) {
            const text = String(e.payload?.text || '')
            const low = text.toLowerCase()
            if (text && has(low)) {
              const at = low.indexOf(terms[0] as string)
              const from = Math.max(0, at - 60)
              const snippet =
                (from ? '…' : '') +
                text.slice(from, at + 100).replace(/\s+/g, ' ') +
                (at + 100 < text.length ? '…' : '')
              hits.push({ seq: e.seq, kind: e.kind, snippet })
            }
          }
          if (hits.length || has(String(s.title).toLowerCase())) {
            results.push({ id: s.id, title: s.title, updated: s['updated'], hits: hits.slice(-5) })
            if (results.length >= limit) {
              break
            }
          }
        }
        sendJson(res, 200, { results })
      },
      'token',
    )

    // POST {conversations:[...]} -> { ids }
    k.http.route('POST', '/import', async (req, res, { json }) => {
      const { conversations } = (await json()) || {}
      if (!Array.isArray(conversations)) {
        return sendJson(res, 400, { error: { message: 'conversations[] required' } })
      }
      const ids = conversations
        .filter((c: any): c is Conversation => !!c && Array.isArray(c.messages))
        .map((c: Conversation) => importConversation(k, c))
      sendJson(res, 200, { ids })
    })
  },
}
