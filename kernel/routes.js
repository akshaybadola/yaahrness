/**
 * Core HTTP API (see docs/KERNEL_HTTP_API.md). Everything else is a plugin route under /api/<plugin>/.
 *
 * Example:
 *   GET  /api/hello                      -> { kernel, token, plugins, tools, services }
 *   POST /api/sessions {"title":"x"}     -> { id }
 *   GET  /api/sessions/<id>/stream       -> server-sent events (persisted + ephemeral)
 */
import fs from 'node:fs'
import { compileRoute } from './router.js'
import { ID_RE, SHA_RE } from './log.js'
import { fail, sendJson } from './util.js'

/** Largest accepted payload of a UI-posted event (serialized JSON). */
const MAX_USER_EVENT = 1_000_000
const IMAGE_MIME = /^image\/(png|jpeg|gif|webp)$/
/** Shorthand: build a kernel-owned route. */
const R = (method, p, handler, auth) => compileRoute(method, p, handler, auth, 'kernel')

/**
 * Build the list of core routes for a kernel.
 *
 * @param {object} k  the kernel
 * @returns {object[]} compiled routes (see router.js)
 */
export function coreRoutes(k) {
  /** Find a session or throw a 404 error. */
  const sess = (id) => {
    const s = k.store.open(id)
    if (!s) {
      throw Object.assign(new Error('No such session'), { status: 404 })
    }
    return s
  }
  /**
   * Start a server-sent-events response. `init(send)` registers listeners and returns a cleanup
   * function that runs when the client disconnects.
   */
  const sse = (req, res, init) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    res.write(': ok\n\n')
    const hb = setInterval(() => res.write(': hb\n\n'), 15000)
    const off = init((id, event, data) =>
      res.write(
        `${id != null ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
      ),
    )
    res.on('close', () => {
      clearInterval(hb)
      off()
    })
  }

  return [
    R('GET', '/hello', (req, res) =>
      sendJson(res, 200, {
        kernel: { version: '1.0.0' },
        token: k.token,
        plugins: [...k.plugins.values()].map((p) => ({
          id: p.manifest.id,
          version: p.manifest.version,
          description: p.manifest.description,
          status: p.status,
          error: p.error || null,
          requires: p.manifest.requires || [],
          provides: p.manifest.provides || [],
          runtime: p.manifest.runtime || 'node',
          contributions: p.rec,
        })),
        tools: k.tools.list(),
        services: [...k.services.entries()].map(([name, s]) => ({ name, plugin: s.plugin })),
      }),
    ),

    R('GET', '/sessions', (req, res) => sendJson(res, 200, { sessions: k.store.list() })),
    R('POST', '/sessions', async (req, res, { json }) => {
      const b = await json()
      const s = k.store.create({
        title: String(b.title || 'New chat').slice(0, 120),
        actor: 'user',
      })
      sendJson(res, 200, { id: s.id })
    }),
    R('GET', '/sessions/:id', (req, res, { params }) => {
      const s = sess(params.id)
      sendJson(res, 200, { id: s.id, title: s.title, lastSeq: s.lastSeq, fork: s.fork })
    }),
    R('DELETE', '/sessions/:id', async (req, res, { params }) => {
      const s = sess(params.id)
      if ([...k.store.sessions.values()].some((x) => x.fork?.parent === s.id)) {
        return fail(res, 409, 'This session has forks; delete them first.')
      }
      await k.runLifecycle('session.deleted', s.id)
      k.store.delete(s.id)
      sendJson(res, 200, { ok: true })
    }),
    R('POST', '/sessions/:id/title', async (req, res, { params, json }) => {
      const s = sess(params.id)
      const t = String((await json()).title || '')
        .trim()
        .slice(0, 120)
      if (!t) {
        return fail(res, 400, 'title required')
      }
      s.append('meta', { title: t }, { actor: 'user' })
      sendJson(res, 200, { ok: true })
    }),
    R('GET', '/sessions/:id/events', (req, res, { params, query }) => {
      const s = sess(params.id)
      const since = Number(query.get('since')) || 0
      sendJson(res, 200, { events: s.readAll().filter((e) => e.seq > since), lastSeq: s.lastSeq })
    }),
    // UI-originated events of kinds a plugin accepted with k.events.acceptUser (e.g. a triage decision).
    R('POST', '/sessions/:id/events', async (req, res, { params, json }) => {
      const s = sess(params.id)
      const b = await json()
      const owner = k.userKinds.get(b.kind)
      if (!owner) {
        return fail(res, 403, `No plugin accepts user events of kind "${b.kind}".`)
      }
      const payload = b.payload ?? {}
      if (typeof payload !== 'object' || Array.isArray(payload)) {
        return fail(res, 400, 'payload must be a JSON object')
      }
      if (JSON.stringify(payload).length > MAX_USER_EVENT) {
        return fail(res, 413, `payload larger than ${MAX_USER_EVENT} bytes`)
      }
      try {
        await owner.validate?.(payload)
      } catch (e) {
        return fail(res, 400, e.message || 'invalid payload')
      }
      const ev = s.append(b.kind, payload, { actor: 'user' })
      sendJson(res, 200, { seq: ev.seq })
    }),
    R('GET', '/sessions/:id/log', (req, res, { params }) => {
      const s = sess(params.id)
      res.writeHead(200, {
        'Content-Type': 'application/x-ndjson',
        'Content-Disposition': `attachment; filename="${s.id}.jsonl"`,
      })
      res.end(
        s
          .readAll()
          .map((e) => JSON.stringify(e))
          .join('\n') + '\n',
      )
    }),
    R('POST', '/sessions/:id/fork', async (req, res, { params, json }) => {
      sess(params.id)
      const b = await json()
      const f = k.store.fork(params.id, Number(b.at), { title: b.title })
      await k.runLifecycle('session.forked', params.id, f.id)
      sendJson(res, 200, { id: f.id })
    }),
    // Live events: persisted ones carry id=seq (EventSource resumes via Last-Event-ID); ephemeral ones have no id.
    R('GET', '/sessions/:id/stream', (req, res, { params, query }) => {
      const s = sess(params.id)
      const since = Number(query.get('since') || req.headers['last-event-id']) || 0
      sse(req, res, (send) => {
        let last = since
        const buf = []
        let replaying = true
        /** A persisted event: buffer it while replaying history, else send it if it is new. */
        const onEv = (ev) => {
          if (ev.session !== s.id) {
            return
          }
          if (replaying) {
            buf.push(ev)
          } else if (ev.seq > last) {
            last = ev.seq
            send(ev.seq, 'event', ev)
          }
        }
        /** An ephemeral event (live deltas, progress): send it as is. */
        const onEph = (e) => {
          if (e.session === s.id) {
            send(null, 'ephemeral', e)
          }
        }
        k.store.on('event', onEv)
        k.ephemeral.on('e', onEph)
        for (const ev of s.events) {
          if (ev.seq > last) {
            last = ev.seq
            send(ev.seq, 'event', ev)
          }
        }
        replaying = false
        for (const ev of buf) {
          if (ev.seq > last) {
            last = ev.seq
            send(ev.seq, 'event', ev)
          }
        }
        return () => {
          k.store.off('event', onEv)
          k.ephemeral.off('e', onEph)
        }
      })
    }),
    // Cheap global feed so the UI can refresh its session list (new sessions from watchdog wakes, titles…)
    R('GET', '/stream', (req, res) =>
      sse(req, res, (send) => {
        /** Tell the UI that a session changed. */
        const on = (ev) =>
          send(null, 'session', { session: ev.session, seq: ev.seq, kind: ev.kind })
        k.store.on('event', on)
        return () => k.store.off('event', on)
      }),
    ),

    // Approvals are log events: the request was appended by the dispatcher, the answer is appended here.
    R('POST', '/approvals/:callId', async (req, res, { params, json }) => {
      const b = await json()
      const s = sess(b.session)
      const key = `${s.id}:${params.callId}`
      if (!k.tools.pending.has(key)) {
        return fail(
          res,
          404,
          'No pending approval for that call (it may have been answered or cancelled).',
        )
      }
      const req_ = s.events.findLast(
        (e) => e.kind === 'approval_request' && e.payload.call_id === params.callId,
      )
      s.append(
        'approval',
        {
          call_id: params.callId,
          granted: !!b.granted,
          by: 'user',
          reason: String(b.reason || '').slice(0, 500),
          remember: !!b.remember,
          tool: req_?.payload.tool,
        },
        { actor: 'user' },
      )
      k.tools.resolveApproval(s.id, params.callId, {
        granted: !!b.granted,
        by: 'user',
        reason: b.reason,
      })
      sendJson(res, 200, { ok: true })
    }),

    R(
      'GET',
      '/blobs/:sha',
      (req, res, { params, query }) => {
        if (!SHA_RE.test(params.sha) || !k.blobs.has(params.sha)) {
          return fail(res, 404, 'Not found')
        }
        const mime = IMAGE_MIME.test(query.get('mime') || '')
          ? query.get('mime')
          : 'application/octet-stream'
        res.writeHead(200, {
          'Content-Type': mime,
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "sandbox; default-src 'none'",
          'Cache-Control': 'private, max-age=31536000, immutable',
        })
        fs.createReadStream(k.blobs.path(params.sha)).pipe(res)
      },
      'query',
    ),

    // Extension points other plugins declared with k.contribute(point, data) — e.g. 'ui.renderer'
    R('GET', '/contributions', (req, res, { query }) => {
      const point = query.get('point')
      sendJson(res, 200, {
        contributions: k.contributions.filter((c) => !point || c.point === point),
      })
    }),
    R('GET', '/assets/:plugin/:file', (req, res, { params }) => {
      const dir = k.assetDirs.get(params.plugin)
      if (!dir || !/^[\w.-]+\.(js|mjs|css|json|svg|png)$/.test(params.file)) {
        return fail(res, 404, 'Not found')
      }
      const p = `${dir}/${params.file}`
      if (!fs.existsSync(p)) {
        return fail(res, 404, 'Not found')
      }
      const type = params.file.endsWith('.css')
        ? 'text/css'
        : params.file.endsWith('.json')
          ? 'application/json'
          : params.file.endsWith('.svg')
            ? 'image/svg+xml'
            : params.file.endsWith('.png')
              ? 'image/png'
              : 'text/javascript'
      res.writeHead(200, {
        'Content-Type': type,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-cache',
      })
      fs.createReadStream(p).pipe(res)
    }),
  ]
}
