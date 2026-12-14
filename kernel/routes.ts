/**
 * Core HTTP API (see docs/KERNEL_HTTP_API.md). Everything else is a plugin route under /api/<plugin>/.
 *
 * Example:
 *   GET  /api/hello                      -> { kernel, authenticated, plugins, tools, services }
 *   GET  /api/login?code=<one-time code>  -> sign-in cookie, redirect to /
 *   POST /api/sessions {"title":"x"}     -> { id }
 *   GET  /api/sessions/<id>/stream       -> server-sent events (persisted + ephemeral)
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Kernel, PluginEntry } from './index.ts'
import type { Route } from './router.ts'
import type { MountRequest } from './confine.ts'
import {
  requestedMounts,
  normaliseApprovals,
  refusedMount,
  expandHome,
  requireLevel,
} from './confine.ts'
import fs from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import path from 'node:path'
import { compileRoute } from './router.ts'
import { declared } from './caps.ts'
import { ID_RE, SHA_RE } from './log.ts'
import { env, fail, readJsonFile, sendJson, validateArgs, within } from './util.ts'
import { configFileProblem, readConfig, writeConfig } from './configfile.ts'
import { depGraph, needsOf, providesOf, serviceNames } from './deps.ts'
import { KERNEL_VERSION, runtimeOf } from './plugins.ts'
import { busyReport } from './managed.ts'
import {
  applyValues,
  checkSchema,
  locationsPath,
  resolveLocations,
  resolvePath,
  getPath,
  setPath,
  validateField,
  envKeyRefusal,
  HAND_EDIT_ENV,
  kernelFields,
  writeJsonAtomic,
} from './settings.ts'
import {
  fromEditor,
  maskSecrets,
  optionStates,
  optionsOf,
  shellValue,
  shellViews,
  unmaskSecrets,
  withShell,
} from './options.ts'
import type { Option } from './options.ts'
import { MandateError } from './mandates.ts'
import type { Narrow } from './mandates.ts'

/** Largest accepted payload of a UI-posted event (serialized JSON). */
const MAX_USER_EVENT = 1_000_000
const IMAGE_MIME = /^image\/(png|jpeg|gif|webp)$/
/* eslint-disable @typescript-eslint/no-explicit-any */
/** What a route handler gets besides req and res. */
export interface RouteCtx {
  params: Record<string, any>
  query: URLSearchParams
  json: () => Promise<any>
  kernel?: Kernel
}
export type Handler = (req: IncomingMessage, res: ServerResponse, ctx: RouteCtx) => unknown
/** Shorthand: build a kernel-owned route. */
const R = (method: string, p: string, handler: Handler, auth?: string) =>
  compileRoute(method, p, handler as (...a: any[]) => unknown, auth, 'kernel')

/** A MandateError keeps its status; anything else is a 500. */
function mandateFailure(e: unknown): Error {
  const status = e instanceof MandateError ? e.status : 500
  return Object.assign(e instanceof Error ? e : new Error(String(e)), { status })
}
/** The narrowing fields of a request body (only the ones given). */
function narrowing(b: any): Narrow {
  const out: Narrow = {}
  if (b?.expires !== undefined) {
    out.expires = Number(b.expires)
  }
  if (b?.maxCalls && typeof b.maxCalls === 'object') {
    out.maxCalls = Object.fromEntries(Object.entries(b.maxCalls).map(([k2, v]) => [k2, Number(v)]))
  }
  if (Array.isArray(b?.remove)) {
    out.remove = b.remove.map(String)
  }
  if (b?.autopilotRuns !== undefined) {
    out.autopilotRuns = Number(b.autopilotRuns)
  }
  return out
}

/**
 * Extra fields for an event on the global feed (`GET /stream`), so a UI can react without
 * reading the session: a `notify` event carries `notify: {level, title, text, session?, qid?}`
 * (texts capped). Other kinds carry nothing extra.
 */
export function brief(ev: any) {
  if (ev.kind !== 'notify' || !ev.payload) {
    return {}
  }
  const p = ev.payload
  const cap = (s: any, n: number) => String(s ?? '').slice(0, n)
  return {
    notify: {
      level: p.level || 'info',
      title: cap(p.title, 200),
      text: cap(p.text, 1000),
      ...(p.session ? { session: p.session } : {}),
      ...(p.data?.qid ? { qid: p.data.qid } : {}),
    },
  }
}

/**
 * Build the list of core routes for a kernel.
 */
export function coreRoutes(k: Kernel): Route[] {
  /** Find a session or throw a 404 error. */
  const sess = (id: string) => {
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
  const sse = (req: any, res: any, init: any) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    res.write(': ok\n\n')
    const hb = setInterval(() => res.write(': hb\n\n'), 15000)
    const off = init((id: string, event: any, data: any) =>
      res.write(
        `${id != null ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
      ),
    )
    res.on('close', () => {
      clearInterval(hb)
      off()
    })
  }

  const publicRoutes = [
    // public: says whether the caller is signed in; everything else only once it is. Never the token.
    R(
      'GET',
      '/hello',
      (req: any, res: any) => {
        if (k.authenticate(req, new URL(req.url, 'http://x'), 'token')) {
          return sendJson(res, 200, {
            kernel: { version: '1.0.0' },
            authenticated: false,
            login:
              'Open the login link printed when the harness started, or run `npm run login` to get a new one.',
          })
        }
        return hello(res)
      },
      'none',
    ),
    // one-time login link -> session cookie -> the app
    R(
      'GET',
      '/login',
      (req: any, res: any, { query }) => {
        if (!k.auth.useCode(query.get('code') ?? '')) {
          res.writeHead(403, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'Content-Security-Policy': "default-src 'none'",
          })
          return res.end(
            '<!doctype html><title>Login link not valid</title><p>This login link is expired, ' +
              'already used or not for this harness. Run <code>npm run login</code> (or restart ' +
              'the harness) for a new one.</p>',
          )
        }
        res.writeHead(303, {
          'Set-Cookie': k.auth.setCookie(),
          Location: '/',
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
        })
        res.end()
      },
      'none',
    ),
    R('POST', '/logout', (req: any, res: any) => {
      res.setHeader('Set-Cookie', k.auth.setCookie(true))
      sendJson(res, 200, { ok: true })
    }),
  ]
  /** The signed-in /hello payload. */
  function hello(res: any) {
    sendJson(res, 200, {
      kernel: { version: '1.0.0' },
      authenticated: true,
      // the enforced floor (docs/SECURITY.md): confine.require level and undeclared-capability policy
      security: {
        confineRequire: requireLevel(k),
        undeclared: k.caps.undeclared,
        capabilitiesMode: k.caps.mode,
      },
      plugins: [...k.plugins.values()].map((p) => ({
        id: p.manifest.id,
        version: p.manifest.version,
        description: p.manifest.description,
        status: p.status,
        error: p.error || null,
        requires: serviceNames(p.manifest).requires,
        provides: serviceNames(p.manifest).provides,
        runtime: p.manifest.runtime || 'node',
        mode: p.mode || null,
        confinement: confinementOf(k, p),
        contributions: p.rec,
      })),
      tools: k.tools.list(),
      services: [...k.services.entries()].map(([name, s]) => ({ name, plugin: s.plugin })),
    })
  }
  return [
    ...publicRoutes,

    R('GET', '/plugins/:id/capabilities', (req: any, res: any, { params }) => {
      const p = k.plugins.get(params.id)
      if (!p) {
        return fail(res, 404, `no plugin "${params.id}"`)
      }
      sendJson(res, 200, {
        id: params.id,
        mode: p.mode || null,
        confinement: confinementOf(k, p),
        ...k.caps.report(params.id, p.manifest),
        // sessions the user pointed it at through its routes (kernel/session-grants.js)
        sessionGrants: k.sessionGrants.list(params.id),
      })
    }),
    // revoke one: the plugin no longer reaches that session (unless it created or works in it)
    R('DELETE', '/plugins/:id/session-grants/:session', (req: any, res: any, { params }) => {
      const had = k.sessionGrants.revoke(params.id, params.session)
      k.invoked.get(params.id)?.delete(params.session)
      sendJson(res, had ? 200 : 404, { ok: had })
    }),

    // recent log lines (newest last): ?level=warn&scope=llm&limit=200; token because lines may name hosts and paths
    R(
      'GET',
      '/logs',
      (req: any, res: any, { query }) => {
        const order: Record<string, number> = { debug: 10, info: 20, warn: 30, error: 40 }
        const min = order[query.get('level') ?? ''] || 0
        const scope = query.get('scope')
        const limit = Math.min(Number(query.get('limit')) || 200, 1000)
        const lines = k.logger.ring.filter(
          (l: any) => (order[l.level] ?? 0) >= min && (!scope || l.scope === scope),
        )
        sendJson(res, 200, {
          level: k.logger.level,
          file: k.logger.file,
          kernelFile: k.logger.kernelFile,
          lines: lines.slice(-limit),
        })
      },
      'token',
    ),
    R(
      'POST',
      '/logs/level',
      async (req: any, res: any, { json }) => {
        const b = await json()
        k.logger.setLevel(String(b.level))
        sendJson(res, 200, { level: k.logger.level })
      },
      'token',
    ),

    R('GET', '/sessions', (req: any, res: any) => sendJson(res, 200, { sessions: k.store.list() })),
    R('POST', '/sessions', async (req: any, res: any, { json }) => {
      const b = await json()
      const s = k.store.create({
        title: String(b.title || 'New chat').slice(0, 120),
        actor: 'user',
      })
      sendJson(res, 200, { id: s.id })
    }),
    R('GET', '/sessions/:id', (req: any, res: any, { params }) => {
      const s = sess(params.id)
      sendJson(res, 200, { id: s.id, title: s.title, lastSeq: s.lastSeq, fork: s.fork })
    }),
    R('DELETE', '/sessions/:id', async (req: any, res: any, { params }) => {
      const s = sess(params.id)
      if ([...k.store.sessions.values()].some((x) => x.fork?.parent === s.id)) {
        return fail(res, 409, 'This session has forks; delete them first.')
      }
      await k.runLifecycle('session.deleted', s.id)
      k.mandates.drop(s.id)
      k.store.delete(s.id)
      sendJson(res, 200, { ok: true })
    }),
    // archive: the log moves to sessions/archive/ (files, workspace and blobs are kept)
    R('POST', '/sessions/:id/archive', async (req: any, res: any, { params }) => {
      const s = sess(params.id)
      if ([...k.store.sessions.values()].some((x) => x.fork?.parent === s.id)) {
        return fail(res, 409, 'This session has forks; archive them first.')
      }
      await k.runLifecycle('session.archived', s.id)
      k.store.archive(s.id)
      sendJson(res, 200, { ok: true })
    }),
    R('GET', '/archive', (req: any, res: any) =>
      sendJson(res, 200, { sessions: k.store.listArchived() }),
    ),
    R('POST', '/archive/:id/restore', async (req: any, res: any, { params }) => {
      let fork
      try {
        fork = k.store.archivedFork(params.id)
      } catch {
        return fail(res, 404, 'No such archived session')
      }
      if (fork && !k.store.open(fork.parent)) {
        return fail(res, 409, `This chat is a fork of ${fork.parent}; restore that one first.`)
      }
      try {
        k.store.unarchive(params.id)
      } catch (e) {
        return fail(res, 409, (e as Error).message)
      }
      await k.runLifecycle('session.restored', params.id)
      sendJson(res, 200, { ok: true, id: params.id })
    }),
    R('DELETE', '/archive/:id', async (req: any, res: any, { params }) => {
      if (!k.store.listArchived().some((x: any) => x.id === params.id)) {
        return fail(res, 404, 'No such archived session')
      }
      if (k.store.listArchived().some((x: any) => x.fork?.parent === params.id)) {
        return fail(res, 409, 'Archived forks of this chat need it; delete them first.')
      }
      await k.runLifecycle('session.deleted', params.id)
      k.store.deleteArchived(params.id)
      sendJson(res, 200, { ok: true })
    }),
    R('POST', '/sessions/:id/title', async (req: any, res: any, { params, json }) => {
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
    R('GET', '/sessions/:id/events', (req: any, res: any, { params, query }) => {
      const s = sess(params.id)
      const since = Number(query.get('since')) || 0
      sendJson(res, 200, {
        events: s.readAll().filter((e: any) => e.seq > since),
        lastSeq: s.lastSeq,
      })
    }),
    // UI-originated events of kinds a plugin accepted with k.events.acceptUser (e.g. a triage decision).
    R('POST', '/sessions/:id/events', async (req: any, res: any, { params, json }) => {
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
        return fail(res, 400, (e as Error).message || 'invalid payload')
      }
      const ev = s.append(b.kind, payload, { actor: 'user' })
      sendJson(res, 200, { seq: ev.seq })
    }),
    R('GET', '/sessions/:id/log', (req: any, res: any, { params }) => {
      const s = sess(params.id)
      res.writeHead(200, {
        'Content-Type': 'application/x-ndjson',
        'Content-Disposition': `attachment; filename="${s.id}.jsonl"`,
      })
      res.end(
        s
          .readAll()
          .map((e: any) => JSON.stringify(e))
          .join('\n') + '\n',
      )
    }),
    R('POST', '/sessions/:id/fork', async (req: any, res: any, { params, json }) => {
      sess(params.id)
      const b = await json()
      const f = k.store.fork(params.id, Number(b.at), { title: b.title })
      await k.runLifecycle('session.forked', params.id, f.id)
      sendJson(res, 200, { id: f.id })
    }),
    // Live events: persisted ones carry id=seq (EventSource resumes via Last-Event-ID); ephemeral ones have no id.
    R('GET', '/sessions/:id/stream', (req: any, res: any, { params, query }) => {
      const s = sess(params.id)
      const since = Number(query.get('since') || req.headers['last-event-id']) || 0
      sse(req, res, (send: any) => {
        let last = since
        const buf: any[] = []
        let replaying = true
        /** A persisted event: buffer it while replaying history, else send it if it is new. */
        const onEv = (ev: any) => {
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
        const onEph = (e: any) => {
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
    R('GET', '/stream', (req: any, res: any) =>
      sse(req, res, (send: any) => {
        /** Tell the UI that a session changed. */
        const on = (ev: any) =>
          send(null, 'session', { session: ev.session, seq: ev.seq, kind: ev.kind, ...brief(ev) })
        k.store.on('event', on)
        return () => k.store.off('event', on)
      }),
    ),

    // Tool calls waiting for a human, in every session, oldest first (the UI's request modal)
    R('GET', '/approvals', (req: any, res: any) =>
      sendJson(res, 200, {
        approvals: [...k.tools.pending.values()]
          .map((p) => p.request)
          .filter(Boolean)
          .map((r) => ({ ...r, title: k.store.open(r.session)?.title || '' }))
          .sort((a, b) => a.ts - b.ts),
      }),
    ),
    // Mandates (kernel/mandates.ts, SECURITY.md finding R): the user's envelopes for tool calls.
    // Same auth as approvals: the sign-in cookie with x-harness-request, or the API token. A plugin
    // has no mandate API; `mandate_propose` only drafts, the user's UI posts the proposal.
    R('GET', '/mandates', (req: any, res: any, { query }) =>
      sendJson(res, 200, { mandates: k.mandates.list(query.get('session') || undefined) }),
    ),
    R('POST', '/mandates', async (req: any, res: any, { json }) => {
      const b = await json()
      // no session: a new chat for it ("Start chat with this mandate"); it is removed again when
      // the proposal is refused
      const made = b.session
        ? null
        : k.store.create({ title: String(b.title || 'Mandate').slice(0, 120), actor: 'user' })
      try {
        const m = await k.mandates.propose(made?.id ?? String(b.session), b, { actor: 'user' })
        sendJson(res, 200, { mandate: m, session: m.session })
      } catch (e) {
        if (made) {
          k.store.delete(made.id)
        }
        throw mandateFailure(e)
      }
    }),
    R('GET', '/mandates/:id', (req: any, res: any, { params }) => {
      const m = k.mandates.get(params.id)
      return m ? sendJson(res, 200, { mandate: m }) : fail(res, 404, 'No such mandate')
    }),
    R('GET', '/mandates/:id/uses', (req: any, res: any, { params }) => {
      if (!k.mandates.get(params.id)) {
        return fail(res, 404, 'No such mandate')
      }
      sendJson(res, 200, { uses: k.mandates.uses(params.id) })
    }),
    // approve (optionally narrowed in the same step), narrow, revoke: refused for plugins by the
    // same rule as approvals; approve also refuses once the chat has agent activity
    R('POST', '/mandates/:id/approve', async (req: any, res: any, { params, json }) => {
      const b = await json()
      try {
        sendJson(res, 200, { mandate: await k.mandates.approve(params.id, narrowing(b)) })
      } catch (e) {
        throw mandateFailure(e)
      }
    }),
    R('POST', '/mandates/:id/narrow', async (req: any, res: any, { params, json }) => {
      const b = await json()
      try {
        sendJson(res, 200, { mandate: k.mandates.narrow(params.id, narrowing(b)) })
      } catch (e) {
        throw mandateFailure(e)
      }
    }),
    R('POST', '/mandates/:id/revoke', async (req: any, res: any, { params, json }) => {
      const b = await json()
      try {
        sendJson(res, 200, { mandate: k.mandates.revoke(params.id, b.reason) })
      } catch (e) {
        throw mandateFailure(e)
      }
    }),
    // Folder access plugins ask for that the user has neither approved nor denied (SECURITY.md)
    R(
      'GET',
      '/access-requests',
      (req: any, res: any) => {
        const file = readConfigFile(k)
        const out = []
        for (const p of k.plugins.values()) {
          if (!p.manifest?.dir || p.status === 'disabled') {
            continue
          }
          const asked = mountsView(k, p.manifest, file).filter(
            (r) => !r.approved && !r.refused && !r.denied,
          )
          if (asked.length) {
            out.push({
              plugin: p.manifest.id,
              description: p.manifest.description || '',
              where: whereOf(k, p),
              requests: asked,
            })
          }
        }
        sendJson(res, 200, { plugins: out })
      },
      'token',
    ),

    // Approvals are log events: the request was appended by the dispatcher, the answer is appended here.
    R('POST', '/approvals/:callId', async (req: any, res: any, { params, json }) => {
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
      const req_: any = s.events.findLast(
        (e: any) => e.kind === 'approval_request' && e.payload.call_id === params.callId,
      )
      let args
      if (b.granted && b.args !== undefined) {
        const spec = k.tools.specs.get(req_?.payload.tool)
        if (!spec || !b.args || typeof b.args !== 'object' || Array.isArray(b.args)) {
          return fail(res, 400, 'args must be an object of arguments for the tool')
        }
        const bad = validateArgs(spec.parameters, b.args)
        if (bad) {
          return fail(res, 400, `Invalid arguments: ${bad}`)
        }
        if (JSON.stringify(b.args) !== JSON.stringify(req_.payload.args)) {
          args = b.args
        }
      }
      s.append(
        'approval',
        {
          call_id: params.callId,
          granted: !!b.granted,
          by: 'user',
          reason: String(b.reason || '').slice(0, 500),
          remember: !!b.remember,
          tool: req_?.payload.tool,
          // "allow all from this plugin": the grant covers every ACT tool its owner registered
          ...(b.remember && b.scope === 'plugin'
            ? { plugin: k.tools.specs.get(req_?.payload.tool)?.owner }
            : {}),
          ...(args ? { args } : {}),
        },
        { actor: 'user' },
      )
      k.tools.resolveApproval(s.id, params.callId, {
        granted: !!b.granted,
        by: 'user',
        reason: b.reason,
        ...(args ? { args } : {}),
      })
      sendJson(res, 200, { ok: true, edited: !!args })
    }),

    R(
      'GET',
      '/blobs/:sha',
      (req: any, res: any, { params, query }) => {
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
      'token', // the sign-in cookie for <img>; no ?token= in URLs
    ),

    // Extension points other plugins declared with k.contribute(point, data) — e.g. 'ui.renderer'
    // ---- configuration (docs/KERNEL_HTTP_API.md "Configuration"): typed plugin settings from
    // manifests, enable/disable, options by variable name, and an in-process restart.
    R('GET', '/config', (req: any, res: any) => sendJson(res, 200, configView(k)), 'token'),
    // managed mode: may the gateway stop this kernel now? {busy, why: [what would be cut off]}
    R('GET', '/managed/busy', async (req: any, res: any) => {
      if (!k.managed) {
        return fail(res, 404, 'not a managed kernel')
      }
      sendJson(res, 200, await busyReport(k))
    }),
    R(
      'PUT',
      '/config/plugins/:id',
      async (req: any, res: any, { params, json }) => {
        const p = k.plugins.get(params.id)
        if (!p) {
          return fail(res, 404, `No plugin "${params.id}"`)
        }
        const b = await json()
        const fields = p.manifest.settings?.fields || []
        const file = readConfigFile(k)
        const current = file.plugins?.config?.[params.id] || {}
        let next: any
        let errors
        if (b.config !== undefined) {
          if (!b.config || typeof b.config !== 'object' || Array.isArray(b.config)) {
            return fail(res, 400, 'config must be an object')
          }
          // GET /config shows secrets masked; one that comes back unchanged keeps its value
          next = unmaskSecrets({ ...p.manifest, id: params.id }, current, b.config)
          errors = fields.flatMap((f: any) => validateField(f, getPath(next, f.key)))
        } else {
          const r = applyValues(current, fields, b.values)
          next = r.config
          errors = r.errors
        }
        for (const f of fields.filter((x: any) => handEdit(x))) {
          if (JSON.stringify(getPath(next, f.key)) !== JSON.stringify(getPath(current, f.key))) {
            errors.push(`${f.key} decides which programs run: change it by editing ${k.configPath}`)
          }
        }
        errors.push(...undeclaredChanges(fields, current, next, k.configPath))
        if (errors.length) {
          return sendJson(res, 400, { error: { message: errors.join('; ') }, errors })
        }
        file.plugins ||= {}
        file.plugins.config ||= {}
        if (Object.keys(next).length) {
          file.plugins.config[params.id] = next
        } else {
          delete file.plugins.config[params.id]
        }
        const live = await applyLive(k, p, fields, current, next)
        writeConfigFile(k, file, !live)
        const shell = withShell({ ...p.manifest, id: params.id }, next).overridden
        /** Did this save change the key? (only those count as shadowed: the others were before) */
        const changed = (key: string) =>
          JSON.stringify(getPath(next, key)) !== JSON.stringify(getPath(current, key))
        sendJson(res, 200, {
          ok: true,
          config: maskSecrets({ ...p.manifest, id: params.id }, next),
          restartNeeded: !live,
          sandboxRestart: live === 'sandbox',
          // keys the shell overrides: saved, but the shell's value stays in effect
          shadowed: Object.entries(shell)
            .filter(([key]) => changed(key))
            .map(([key, name]) => `${key} (${name})`),
        })
      },
      'token',
    ),
    // folder access a plugin asks for (capabilities.fs, mounts): approve or revoke (SECURITY.md)
    R(
      'POST',
      '/config/mounts/:id',
      async (req: any, res: any, { params, json }) => {
        const p = k.plugins.get(params.id)
        if (!p) {
          return fail(res, 404, `No plugin "${params.id}"`)
        }
        const b = await json()
        const file = readConfigFile(k)
        const asked = mountsView(k, p.manifest, file)
        let list = normaliseApprovals(k, file.plugins?.approvedMounts?.[params.id])
        let denied = normaliseApprovals(k, file.plugins?.deniedMounts?.[params.id])
        for (const d of b.deny || []) {
          const r = asked.find((x) => x.path === path.resolve(k.root, expandHome(d.path ?? d)))
          if (!r) {
            return fail(res, 400, `${params.id} does not ask for "${d.path ?? d}"`)
          }
          denied = denied.filter((x) => x.path !== r.path)
          denied.push({ path: r.path, mode: r.mode })
          list = list.filter((x) => x.path !== r.path)
        }
        for (const a of b.approve || []) {
          const r = asked.find((x) => x.path === path.resolve(k.root, expandHome(a.path)))
          if (!r) {
            return fail(res, 400, `${params.id} does not ask for "${a.path}"`)
          }
          if (r.refused) {
            return fail(res, 400, `"${r.path}" can never be mounted: ${r.refused}`)
          }
          const mode = a.mode === 'rw' ? 'rw' : r.mode
          if (mode === 'rw' && r.mode !== 'rw') {
            return fail(res, 400, `${params.id} asks for "${r.path}" read-only`)
          }
          list = list.filter((x) => x.path !== r.path)
          list.push({ path: r.path, mode })
          denied = denied.filter((x) => x.path !== r.path)
        }
        const revoke = b.revoke === 'all' ? null : (b.revoke || []).map((x: any) => x.path ?? x)
        list = revoke
          ? list.filter(
              (x) => !revoke.some((r: any) => path.resolve(k.root, expandHome(r)) === x.path),
            )
          : []
        file.plugins ||= {}
        file.plugins.approvedMounts ||= {}
        if (list.length) {
          file.plugins.approvedMounts[params.id] = list
        } else {
          delete file.plugins.approvedMounts[params.id]
        }
        // a denial only stops the request from being asked again; it mounts nothing either way
        file.plugins.deniedMounts ||= {}
        if (denied.length) {
          file.plugins.deniedMounts[params.id] = denied
        } else {
          delete file.plugins.deniedMounts[params.id]
        }
        if (!Object.keys(file.plugins.deniedMounts).length) {
          delete file.plugins.deniedMounts
        }
        writeConfigFile(k, file)
        k.log.info(`folder access for ${params.id} changed`, { approved: list, denied })
        sendJson(res, 200, {
          ok: true,
          approved: list,
          mounts: mountsView(k, p.manifest, file),
          restartNeeded: true,
        })
      },
      'token',
    ),
    // what else changes when a plugin is switched (dependencies pulled in, dependents switched off)
    R(
      'GET',
      '/config/plan',
      (req: any, res: any, { query }) => {
        const p = k.plugins.get(query.get('id') ?? '')
        if (!p) {
          return fail(res, 404, `No plugin "${query.get('id')}"`)
        }
        const on = query.get('enabled') === 'true'
        const enabled = new Set<string>(readConfigFile(k).plugins?.enabled || enabledIds(k))
        const plan = graphOf(k).plan(p.manifest.id, on, enabled)
        sendJson(res, 200, {
          ...plan,
          confirm: on ? null : p.manifest.settings?.confirmDisable || null,
        })
      },
      'token',
    ),
    R(
      'PUT',
      '/config/enabled',
      async (req: any, res: any, { json }) => {
        const b = await json()
        const p = k.plugins.get(b.id)
        if (!p) {
          return fail(res, 404, `No plugin "${b.id}"`)
        }
        const confirm = p.manifest.settings?.confirmDisable
        if (!b.enabled && confirm && !b.confirmed) {
          return sendJson(res, 409, { error: { message: confirm }, confirm })
        }
        const file = readConfigFile(k)
        const list = new Set<string>(file.plugins?.enabled || enabledIds(k))
        const plan = graphOf(k).plan(b.id, !!b.enabled, list)
        if (b.enabled) {
          list.add(b.id)
        } else {
          list.delete(b.id)
        }
        if (b.cascade) {
          plan.enable.forEach((id) => list.add(id))
          plan.disable.forEach((id) => list.delete(id))
        }
        file.plugins ||= {}
        file.plugins.enabled = [...list]
        writeConfigFile(k, file)
        const warnings = graphOf(k)
          .check(b.id, list)
          .filter(() => b.enabled)
        if (!b.cascade) {
          warnings.push(...plan.disable.map((id) => `"${id}" depends on it and will fail to load`))
        }
        warnings.push(...plan.problems)
        if (env('HARNESS_PLUGINS')) {
          warnings.push('HARNESS_PLUGINS is set in the environment and overrides this list')
        }
        sendJson(res, 200, {
          ok: true,
          enabled: file.plugins.enabled,
          changed: b.cascade
            ? { enable: plan.enable, disable: plan.disable }
            : { enable: [], disable: [] },
          warnings,
          restartNeeded: true,
        })
      },
      'token',
    ),
    // choose the config file: {config?: path | null (default), copy?}. Written to
    // <home>/locations.json; used from the next restart. copy: copy the current file to a new
    // location that does not exist yet.
    R(
      'PUT',
      '/config/locations',
      async (req: any, res: any, { json }) => {
        if (!k.host) {
          return fail(
            res,
            501,
            'This kernel was not started by the host; set the path in the shell',
          )
        }
        const b = await json()
        const where = resolveLocations(k.root, k.home)
        const file = locationsPath(k.home)
        const saved = readJsonFile(file, {})
        delete saved.env // the env file is gone (config:migrate)
        if ('config' in b) {
          if (where.config.source === 'shell') {
            return fail(res, 409, `config: set by ${where.config.variable} in the shell`)
          }
          if (b.config === null || b.config === '') {
            delete saved.config
          } else if (typeof b.config !== 'string') {
            return fail(res, 400, 'config: path must be a string')
          } else {
            const target = resolvePath(b.config, k.root)
            if (!fs.existsSync(path.dirname(target))) {
              return fail(res, 400, `config: folder ${path.dirname(target)} does not exist`)
            }
            if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
              return fail(res, 400, `config: ${target} is a folder`)
            }
            const problem = configFileProblem(target, k.home)
            if (problem) {
              return fail(res, 400, `config: ${target}: ${problem}`)
            }
            // K-2: browser code may move the current config to a new file or go back to the
            // default, but never point the kernel at another existing file (one it could have
            // written itself): that is a hand edit (locations.json or the shell variable)
            const known = [where.config.default, k.configPath]
              .filter(Boolean)
              .map((p) => path.resolve(String(p)))
            if (fs.existsSync(target) && !known.includes(target)) {
              return fail(
                res,
                403,
                `config: ${target} already exists; to use an existing file, set ` +
                  `${where.config.variable} in the shell or edit ${file} by hand`,
              )
            }
            const from = k.configPath
            if (b.copy && !fs.existsSync(target) && from && fs.existsSync(from)) {
              fs.copyFileSync(from, target)
              fs.chmodSync(target, 0o600)
            }
            saved.config = target
          }
        }
        writeJsonAtomic(file, saved)
        k.host.restartNeeded = true
        sendJson(res, 200, {
          ok: true,
          restartNeeded: true,
          locations: resolveLocations(k.root, k.home),
        })
      },
      'token',
    ),
    // set or remove options by variable name (the Config tab): each is written where the config
    // file holds it (server.port, plugins.config.llm.providers.azure.key, env.<NAME>, …)
    // kernel options by their path in the config file (server.port, log.file, ...): typed values
    // as the Config tab edits them; hand-edit ones (they decide what code runs) are refused
    R(
      'PUT',
      '/config/kernel',
      async (req: any, res: any, { json }) => {
        const b = await json()
        const fields = kernelFields()
        const file = readConfigFile(k)
        const { config: next, errors } = applyValues(file, fields, b.values)
        for (const f of fields.filter((x) => handEdit(x))) {
          if (JSON.stringify(getPath(next, f.key)) !== JSON.stringify(getPath(file, f.key))) {
            errors.push(
              `${f.key} decides what code runs and how: change it by editing ${k.configPath}`,
            )
          }
        }
        if (errors.length) {
          return sendJson(res, 400, { error: { message: errors.join('; ') }, errors })
        }
        writeConfigFile(k, next)
        const shell = shellViews(fields)
        sendJson(res, 200, {
          ok: true,
          restartNeeded: true,
          shadowed: Object.keys(b.values || {})
            .filter((key) => shell[key] && !shell[key].error)
            .map((key) => `${key} (${shell[key]?.name})`),
        })
      },
      'token',
    ),
    R(
      'PUT',
      '/config/env',
      async (req: any, res: any, { json }) => {
        const b = await json()
        const file = readConfigFile(k)
        const options = optionsOf(manifestsOf(k))
        const byName = new Map(options.map((o) => [o.name, o]))
        const { fields, secrets } = declaredEnv(k)
        const where = k.configPath as string
        const shadowed: string[] = []
        /** The option a name is written to (undeclared secrets: under env:), or why not. */
        const target = (key: string): Option | string => {
          const why = envKeyRefusal(key, fields, secrets, where)
          if (why) {
            return why
          }
          const o = byName.get(key)
          if (o?.shellOnly) {
            return `${key} is read from the shell only`
          }
          return (
            o || {
              name: key,
              path: ['env', key],
              field: { key, type: 'string' },
              owner: 'kernel',
              kind: 'env',
              shellOnly: false,
            }
          )
        }
        for (const [key, v] of Object.entries(b.set || {})) {
          const o = target(key)
          if (typeof o === 'string') {
            return fail(res, 400, o)
          }
          if (typeof v !== 'string' || v.includes('\n')) {
            return fail(res, 400, `${key}: value must be a single-line string`)
          }
          const r = fromEditor(o.field, v)
          if ('error' in r) {
            return fail(res, 400, r.error.replace(/^shell variable for /, ''))
          }
          setPath(file, o.path.join('.'), r.value)
          if (shellValue(key) !== undefined) {
            shadowed.push(key)
          }
        }
        for (const key of b.unset || []) {
          // removing one can change behaviour as much as setting it (PATH back to the shell's)
          const o = target(String(key))
          if (typeof o === 'string') {
            if (!/not declared/.test(o) && getPath(file, `env.${key}`) !== undefined) {
              return fail(res, 400, o)
            }
            setPath(file, `env.${key}`, undefined)
            continue
          }
          setPath(file, o.path.join('.'), undefined)
        }
        writeConfigFile(k, file)
        sendJson(res, 200, { ok: true, restartNeeded: true, shadowed })
      },
      'token',
    ),
    // restart every running sandbox container (files kept) so new sandbox settings apply; they
    // start again on next use. Backend-agnostic: the sandbox service's optional restartAll().
    R(
      'POST',
      '/config/sandbox/restart',
      async (req: any, res: any) => {
        const s = k.services.get('sandbox')?.impl
        if (!s?.restartAll) {
          return fail(res, 404, 'The sandbox backend cannot restart its containers')
        }
        const n = await s.restartAll()
        sendJson(res, 200, { ok: true, restarted: n })
      },
      'token',
    ),
    R(
      'POST',
      '/config/restart',
      async (req: any, res: any) => {
        if (!k.host) {
          return fail(
            res,
            501,
            'This kernel was not started by the host (kernel/host.ts); restart the process instead.',
          )
        }
        await k.host.restart()
        sendJson(res, 200, { ok: true })
      },
      'token',
    ),
    R('GET', '/contributions', (req: any, res: any, { query }) => {
      const point = query.get('point')
      sendJson(res, 200, {
        contributions: k.contributions.filter((c: any) => !point || c.point === point),
      })
    }),
    R('GET', '/assets/:plugin/:file', (req: any, res: any, { params }) => serveAsset(res, params)),
    // one level of subdirectory, for vendored libraries (e.g. ui/vendor/pdf.mjs -> /assets/<id>/vendor/pdf.mjs)
    R('GET', '/assets/:plugin/:sub/:file', (req: any, res: any, { params }) =>
      serveAsset(res, params),
    ),
  ]

  /**
   * Serve one static file from a plugin's assets directory (no traversal: names are checked).
   */
  function serveAsset(res: any, params: any) {
    const dir = k.assetDirs.get(params.plugin)
    const subOk = params.sub === undefined || /^[\w-][\w.-]*$/.test(params.sub)
    const nameOk =
      /^[\w-][\w.-]*\.(js|mjs|ts|css|json|svg|png)$/.test(params.file) &&
      !params.file.endsWith('.d.ts')
    if (!dir || !subOk || !nameOk) {
      return fail(res, 404, 'Not found')
    }
    let p = params.sub ? `${dir}/${params.sub}/${params.file}` : `${dir}/${params.file}`
    try {
      // a symlink inside the asset folder must not lead out of it
      p = fs.realpathSync(p)
    } catch {
      return fail(res, 404, 'Not found')
    }
    if (!within(dir, p)) {
      return fail(res, 404, 'Not found')
    }
    if (params.file.endsWith('.ts')) {
      return serveStripped(res, p)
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
  }
}

/** Stripped `.ts` ui modules by real path, rebuilt when the file changes. */
const stripped = new Map<string, { mtimeMs: number; size: number; js: string }>()

/**
 * Serve a plugin's TypeScript browser module as JavaScript: Node's type stripping (erasable
 * syntax only, which tsc enforces; whitespace keeps line and column numbers for the devtools).
 * Imports between ui modules keep `.ts` and come back through this route.
 */
function serveStripped(res: ServerResponse, abs: string) {
  let hit
  try {
    const st = fs.statSync(abs)
    hit = stripped.get(abs)
    if (!hit || hit.mtimeMs !== st.mtimeMs || hit.size !== st.size) {
      hit = {
        mtimeMs: st.mtimeMs,
        size: st.size,
        js: stripTypeScriptTypes(fs.readFileSync(abs, 'utf8')),
      }
      stripped.set(abs, hit)
    }
  } catch (e) {
    // a syntax error or non-erasable TypeScript (enum, namespace): say so instead of a blank page
    return fail(res, 500, `${path.basename(abs)}: ${(e as Error).message}`)
  }
  res.writeHead(200, {
    'Content-Type': 'text/javascript; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-cache',
  })
  res.end(hit.js)
}

/**
 * Keys of a plugin's config that no settings field covers and that `next` changes. Plugins read
 * their whole config (sandbox-podman's `podman`, `nsenter`, `envFile` pick host programs and
 * files), so the API may only change what a field declares and validates; everything else is
 * edited in the file, like `handEdit` fields.
 */
export function undeclaredChanges(
  fields: Array<{ key: string }>,
  current: Record<string, unknown>,
  next: Record<string, unknown>,
  configPath: string | null | undefined,
): string[] {
  const covered = new Set(fields.map((f) => String(f.key).split('.')[0]))
  const keys = new Set([...Object.keys(current || {}), ...Object.keys(next || {})])
  return [...keys]
    .filter((key) => !covered.has(key))
    .filter((key) => JSON.stringify(next?.[key]) !== JSON.stringify(current?.[key]))
    .map((key) => `${key} is not a setting of this plugin: change it by editing ${configPath}`)
}

/**
 * Is a plugin enabled by the config (not its current status)?
 */
function enabledIds(k: Kernel): string[] {
  const list = k.config.plugins?.enabled
  return [...k.plugins.values()]
    .filter((p) => (list ? list.includes(p.manifest.id) : p.manifest.default !== false))
    .map((p) => p.manifest.id)
}

/**
 * The config file as on disk now (the kernel's copy may be older), or 409 when not writable.
 */
function readConfigFile(k: Kernel) {
  if (!k.configPath) {
    throw Object.assign(new Error('Configuration is read-only here (no config file).'), {
      status: 409,
    })
  }
  return readConfig(k.configPath, {})
}

/**
 * Write the config file and flag that a restart is needed.
 */
function writeConfigFile(k: Kernel, data: any, restart = true) {
  writeConfig(k.configPath as string, data)
  if (k.host && restart) {
    k.host.restartNeeded = true
  }
}

/**
 * Apply a plugin's new config without a restart when it can: the plugin is running, registered
 * `settings.onChange`, and every changed key is a field with `apply: 'live'` or `'sandbox'`.
 */
async function applyLive(k: Kernel, p: PluginEntry, fields: any, current: any, next: any) {
  const fn = k.onConfig.get(p.manifest.id)
  if (!fn || p.status !== 'loaded') {
    return false
  }
  const top = new Set([...Object.keys(current), ...Object.keys(next)])
  const changed = [...top].filter(
    (key) => JSON.stringify(current[key]) !== JSON.stringify(next[key]),
  )
  let sandbox = false
  for (const key of changed) {
    const f = fields.find((x: any) => x.key === key || x.key.startsWith(key + '.'))
    if (!f || !['live', 'sandbox'].includes(f.apply)) {
      return false
    }
    sandbox ||= f.apply === 'sandbox'
  }
  try {
    // the plugin sees the shell's overrides on top of the saved config, as at start
    await fn(withShell({ ...p.manifest, id: p.manifest.id as string }, next).config)
  } catch (e) {
    // k.logger is the factory (no .warn): this line used to throw TypeError instead of logging
    k.log.warn(
      `${p.manifest.id}: live config change failed, restart needed: ${(e as Error).message}`,
    )
    return false
  }
  return sandbox ? 'sandbox' : 'live'
}

/**
 * Variables the kernel and the plugins declare (what PUT /config/env may write).
 */
function declaredEnv(k: Kernel) {
  const options = optionsOf(manifestsOf(k))
  const fields = options.map((o) => ({ ...o.field, key: o.name }))
  const secrets = []
  for (const p of k.plugins.values()) {
    const d = declared(p.manifest, 'secrets')
    secrets.push(...(Array.isArray(d) ? d : []))
  }
  return { fields, secrets }
}

/** Manifests of every discovered plugin (failed ones have no settings and are skipped). */
function manifestsOf(k: Kernel) {
  return [...k.plugins.values()]
    .map((p) => p.manifest)
    .filter((m) => m.version)
    .map((m) => ({ ...m, id: m.id as string }))
}

/** Does the API refuse to write this field (it picks programs to run)? */
function handEdit(f: any): boolean {
  const names = [f.key, f.env].filter((x) => typeof x === 'string')
  return Boolean(f.handEdit || names.some((n) => HAND_EDIT_ENV.some((re) => re.test(n))))
}

/**
 * Everything the configuration editor shows.
 */
function configView(k: Kernel) {
  const file = k.configPath ? readConfig(k.configPath, {}) : k.config
  const listed = file.plugins?.enabled
  const options = optionsOf(manifestsOf(k)).filter((o) => o.kind !== 'field')
  // handEdit: the API refuses to write it (the UI shows it read-only, with the file to edit)
  /** The Config tab section of an option: the kernel's section, else the plugin's section. */
  const sectionOf = (o: Option) =>
    o.owner === 'kernel'
      ? o.field['section'] || o.field.group
      : k.plugins.get(o.owner)?.manifest.settings?.section || o.owner
  // process variables (settings.env) and the shell-only kernel variables; kernel options with a
  // place in the file are in `kernel`, plugin options in their plugin's `fields`
  const envFields = options
    .filter((o) => o.kind === 'env' || o.shellOnly)
    .map((o) => ({
      ...o.field,
      key: o.name,
      path: o.shellOnly ? null : o.path.join('.'),
      plugin: o.owner,
      section: sectionOf(o),
      handEdit: handEdit({ ...o.field, key: o.name }),
      shellOnly: o.shellOnly,
    }))
  const graph = graphOf(k)
  const enabledNow = new Set<string>(listed || enabledIds(k))
  const plugins = [...k.plugins.values()].map((p) => {
    const m = p.manifest
    const s = m.settings || {}
    const own = file.plugins?.config?.[m.id] || {}
    return {
      id: m.id,
      version: m.version,
      description: m.description,
      runtime: m.runtime || 'node',
      status: p.status,
      error: p.error || null,
      default: m.default !== false,
      enabled: listed ? listed.includes(m.id) : m.default !== false,
      requires: needsOf(m.requires),
      optional: needsOf(m.optional),
      provides: providesOf(m.provides),
      engines: m.engines || null,
      problems: enabledNow.has(m.id) ? graph.check(m.id, enabledNow) : [],
      confirmDisable: s.confirmDisable || null,
      reload: s.reload || 'kernel',
      fields: s.fields || [],
      mounts: mountsView(k, m, file),
      where: whereOf(k, p),
      schemaErrors: [...checkSchema(s.fields || []), ...checkSchema(s.env || [], 'settings.env')],
      // the Config tab section showing all its options (null: its Plugins card shows them)
      section: s.section || null,
      sectionOrder: typeof s.sectionOrder === 'number' ? s.sectionOrder : 100,
      config: maskSecrets({ ...m, id: m.id }, own),
      // keys of the config the shell overrides -> the variable
      shell: m.version ? withShell({ ...m, id: m.id }, own).overridden : {},
      // the same with the shell's values (masked secrets) and values that did not parse
      shellValues: m.version ? shellViews(s.fields || []) : {},
      effective: effectiveOf(k, m.id),
    }
  })
  return {
    // managed mode: the operator's settings, shown read-only (the write routes are off)
    managed: k.managed,
    writable: !!k.configPath && !k.managed,
    restartable: !!k.host && !k.managed,
    restartNeeded: !!k.host?.restartNeeded,
    sandboxRestartable: !!k.services.get('sandbox')?.impl?.restartAll && !k.managed,
    configPath: k.configPath,
    locations: k.host
      ? resolveLocations(k.root, k.home)
      : { config: { path: k.configPath, source: 'fixed' } },
    // files an older harness read that are ignored now (npm run config:migrate)
    legacy: k.host?.legacy || [],
    pluginsFromEnv: env('HARNESS_PLUGINS') || null,
    enabledListed: !!listed,
    // where plugins run (read-only here: edit the config file); values as the kernel uses them
    runtimeConfig: {
      trusted: (k.config.plugins?.trusted || ['plugins']).map((d: any) => ({
        path: path.resolve(k.root, d),
        given: d,
      })),
      trustedIsDefault: !k.config.plugins?.trusted,
      runtime: k.config.plugins?.runtime || {},
      confine: k.config.plugins?.confine || {},
    },
    kernelVersion: KERNEL_VERSION,
    // the kernel's options with a place in the file, edited like a plugin's (PUT /config/kernel)
    kernel: kernelView(file),
    plugins,
    envFields,
    env: optionStates(file, options),
  }
}

/**
 * The kernel's options as the Config tab edits them: fields keyed by their path in the file, the
 * file's values at those paths, and the shell's overrides.
 */
function kernelView(file: Record<string, any>) {
  const fields = kernelFields().map((f) => ({ ...f, handEdit: handEdit(f) }))
  const config: Record<string, any> = {}
  for (const f of fields) {
    const v = getPath(file, f.key)
    if (v !== undefined) {
      setPath(config, f.key, v)
    }
  }
  const shellValues = shellViews(fields)
  const shell = Object.fromEntries(
    Object.entries(shellValues)
      .filter(([, v]) => !v.error)
      .map(([key, v]) => [key, v.name]),
  )
  return { fields, config, shell, shellValues }
}

/**
 * A plugin's reported effective config (k.settings.effective), or null.
 */
function effectiveOf(k: Kernel, id: string) {
  const fn = k.effective.get(id)
  if (!fn) {
    return null
  }
  try {
    const v = typeof fn === 'function' ? fn() : fn
    return v && typeof v === 'object' ? JSON.parse(JSON.stringify(v)) : null
  } catch {
    return null
  }
}

/**
 * The dependency graph of every discovered plugin.
 */
function graphOf(k: Kernel) {
  const manifests = [...k.plugins.values()].map((p) => p.manifest).filter((m) => m.version)
  return depGraph(manifests, KERNEL_VERSION)
}

/**
 * How a plugin is isolated, for GET /hello and the capability report (docs/SECURITY.md).
 */
function confinementOf(kernel: Kernel, p: PluginEntry) {
  if (p.manifest.runtime === 'process') {
    return p.manifest.confinement || { mode: 'none', why: 'not started' }
  }
  if (p.mode?.startsWith('host:')) {
    const started = kernel.hosts.confinementOf(p.mode.slice(5))
    if (started) {
      return started
    }
    return kernel.config.plugins?.hostPermissions === false
      ? { mode: 'none', why: 'plugins.hostPermissions is false' }
      : { mode: 'node-permission' }
  }
  return { mode: 'none', why: 'in-process: full kernel privileges' }
}

/**
 * A plugin's folder requests as the config editor shows them, from the config file on disk (the
 * kernel's copy may be older): `[{path, mode, source, approved, refused?, denied?}]`; `denied`:
 * the user said no (`plugins.deniedMounts`), so the request modal does not ask again.
 */
function mountsView(
  kernel: Kernel,
  m: any,
  file: Record<string, any>,
): Array<MountRequest & { refused?: string; denied?: boolean }> {
  return requestedMounts(kernel, m, {
    config: file.plugins?.config?.[m.id] || {},
    approvals: file.plugins?.approvedMounts?.[m.id] || [],
  }).map((r) => {
    const refused = refusedMount(kernel, r.path)
    if (refused) {
      return { ...r, approved: false, refused }
    }
    const denied = normaliseApprovals(kernel, file.plugins?.deniedMounts?.[m.id]).some(
      (d) => d.path === r.path,
    )
    return !r.approved && denied ? { ...r, denied: true } : r
  })
}

/**
 * Where a plugin runs and why, for the config editor: `{mode, reason, confinement}`.
 * `mode`: inproc | host:<group> | process; computed for disabled plugins too (what enabling
 * them would give).
 */
function whereOf(kernel: Kernel, p: PluginEntry) {
  const m = p.manifest
  if (!m.dir) {
    return { mode: null, reason: 'broken manifest', confinement: null }
  }
  let mode = p.mode && p.mode !== 'invalid' ? p.mode : null
  try {
    mode ||= runtimeOf(kernel, m)
  } catch (e) {
    return { mode: null, reason: (e as Error).message, confinement: null }
  }
  const cfg = kernel.config.plugins || {}
  const reason =
    mode === 'process'
      ? 'process plugin (runtime: "process" in its plugin.json)'
      : cfg.runtime?.[m.id]
        ? `plugins.runtime.${m.id}`
        : mode === 'inproc'
          ? `inside a trusted folder (plugins.trusted${cfg.trusted ? '' : ', default: plugins'})`
          : 'outside the trusted folders (plugins.trusted)'
  return {
    mode,
    reason,
    confinement: p.status === 'loaded' ? confinementOf(kernel, { ...p, mode }) : null,
  }
}
