/**
 * Trajectory viewer plugin: JSON trajectories of sessions and a standalone viewer page.
 *
 *   GET /api/trajectory/                       the viewer (ui/index.html)
 *   GET /api/trajectory/sessions               sessions with step counts, newest first
 *   GET /api/trajectory/sessions/:id           {session, steps, stats} (see model.js)
 *
 * The page uses agent-loop's dry replay (`GET /api/agent-loop/sessions/:id/replay?seq=N`) and diff
 * (`GET /api/agent-loop/diff?a=&b=`) routes when agent-loop is enabled.
 *
 * Example:
 *   curl localhost:5173/api/trajectory/sessions/mwg3x | jq .stats
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { trajectory } from './model.ts'
import type { ServerResponse } from 'node:http'
import type { PluginApi } from '../../sdk/types.ts'

const HERE = path.dirname(fileURLToPath(import.meta.url))

export default {
  /** Register the routes and a UI link. */
  async setup(k: PluginApi) {
    /** Send a JSON reply. */
    const json = (res: ServerResponse, status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify(body))
    }
    await k.http.route('GET', '/', (req, res) => {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(fs.readFileSync(path.join(HERE, 'ui', 'index.html')))
    })
    await k.http.route('GET', '/sessions', async (req, res) => {
      const list = await k.log.list()
      json(res, 200, {
        sessions: [...list].sort((a, b) => Number(b['updated'] || 0) - Number(a['updated'] || 0)),
      })
    })
    await k.http.route('GET', '/sessions/:id', async (req, res, { params }) => {
      const events = await k.log.readAll(params.id)
      if (!events.length) {
        return json(res, 404, { error: { message: `no session "${params.id}"` } })
      }
      const head = events.find((e) => e.kind === 'session')?.payload || {}
      const title =
        [...events].reverse().find((e) => e.kind === 'meta')?.payload.title || head.title
      json(res, 200, {
        session: { id: params.id, title, fork: head.fork || null },
        ...trajectory(events),
      })
    })
    await k.contribute('ui.link', { title: 'Trajectories', href: '/api/trajectory/' })
  },
}
