/**
 * workspace plugin: named bundles of per-plugin settings that a chat picks.
 *
 * A workspace holds one section per managed plugin (sandbox-podman: data folders and limits,
 * sandbox-files: access rules, sandbox-git: repos to import, sandbox-egress: extra domains,
 * agent-loop: plugin switches). The plugin does not write other plugins' events: each managed
 * plugin registers its section and reads its layer through service "workspace" (precedence in
 * sdk/workspace.ts). A chat picks a workspace with the user event `workspace.select`.
 *
 * Example:
 *   POST /api/sessions/s1/events {"kind":"workspace.select","payload":{"workspace":"myproject"}}
 *   PUT  /api/workspace/workspaces/myproject {"title":"myproject","sections":{"sandbox-podman":{"mounts":[{"root":"data","path":"asap"}]}}}
 */
import type { ServerResponse } from 'node:http'
import semver from 'semver'
import type { PluginApi, PluginEvent } from '../../sdk/types.ts'
import type { WorkspaceSection, WorkspaceService } from '../../sdk/services.ts'
import { PLUGIN_RE, checkId, createStore } from './store.ts'

/**
 * Plugin versions this workspace plugin works with, per managed plugin. A plugin outside its range
 * does not register: it keeps its own config, and the panel says why.
 */
export const SUPPORTED: Record<string, string> = {
  'sandbox-podman': '>=1.3.0 <2.0.0',
  'sandbox-files': '>=1.1.0 <2.0.0',
  'sandbox-git': '>=0.2.0 <1.0.0',
  'sandbox-egress': '>=3.2.0 <4.0.0',
  'agent-loop': '>=1.1.0 <2.0.0',
}

/** Send a JSON response. */
const sendJson = (res: ServerResponse, body: unknown, status = 200) => {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

/**
 * A `workspace.select` event the UI (the user) posted, or one this plugin wrote for a new chat (the
 * default workspace). The kernel stamps `origin` and only lets the plugin named by the kind's prefix
 * write it, so no other plugin can make either.
 */
const trusted = (e: PluginEvent | null): e is PluginEvent =>
  !!e &&
  ((e.actor === 'user' && !e['origin']) || (e.actor === 'workspace' && e['origin'] === 'workspace'))

/**
 * Is this `session` event a chat the user started (the "New chat" button, not a fork, an import,
 * a feed or another plugin's session)?
 */
const newUserChat = (e: PluginEvent): boolean => {
  const p = (e.payload ?? {}) as { fork?: unknown; feed?: unknown }
  return e.actor === 'user' && !e['origin'] && !p.fork && !p.feed
}

export default {
  /** Plugin entry point. */
  setup(k: PluginApi) {
    const store = createStore(k.dataDir, (m) => k.logger.warn(m))
    const sections = new Map<string, WorkspaceSection>()
    const refused = new Map<string, string>()
    const listeners = new Set<(id: string) => void>()
    /** Tell the managed plugins a workspace changed. */
    const changed = (id: string) => {
      for (const fn of listeners) {
        try {
          fn(id)
        } catch (e) {
          k.logger.warn(`workspace listener failed: ${(e as Error).message}`)
        }
      }
    }

    /** The workspace a chat selected, with the select event's seq, or null. */
    const selected = (session: string): { id: string; since: number } | null => {
      const e = k.log.latest(session, 'workspace.select')
      if (!trusted(e)) {
        return null
      }
      const id = (e.payload as { workspace?: unknown }).workspace
      return typeof id === 'string' ? { id, since: e.seq } : null
    }

    /** `amend` for one plugin: change its section of the chat's workspace. */
    const amendFor = (plugin: string, session: string, change: (cur: unknown) => unknown) => {
      const section = sections.get(plugin)
      if (!section) {
        throw new Error(`${plugin} has no registered workspace section`)
      }
      const sel = selected(session)
      const w = sel ? store.get(sel.id) : null
      if (!sel || !w) {
        return null
      }
      const current = plugin in w.sections ? section.normalize(w.sections[plugin]) : null
      const next = section.normalize(change(current))
      store.put(sel.id, { title: w.title, sections: { ...w.sections, [plugin]: next } })
      changed(sel.id)
      return { id: sel.id }
    }

    const service: WorkspaceService & {
      forCaller(caller: { plugin: string; inproc: boolean }): WorkspaceService
    } = {
      /** Never called without a caller (the kernel gives plugins the `forCaller` view). */
      amend() {
        throw new Error('amend needs a calling plugin')
      },
      /** The service as one plugin sees it: `amend` changes only that plugin's own section. */
      forCaller(caller) {
        return {
          ...service,
          /** Change the caller's own section (in-process callers only). */
          amend(session, change) {
            if (!caller.inproc) {
              throw new Error('workspace.amend is for plugins in the kernel process')
            }
            return amendFor(caller.plugin, session, change as (cur: unknown) => unknown)
          },
        }
      },
      /** Register a plugin's section if its version is supported. */
      register(plugin, section) {
        const range = SUPPORTED[plugin]
        if (!range) {
          const reason = `${plugin} is not a plugin workspaces manage`
          refused.set(plugin, reason)
          return { ok: false, reason }
        }
        if (!semver.valid(section.version) || !semver.satisfies(section.version, range)) {
          const reason = `${plugin} ${section.version} is outside ${range}`
          refused.set(plugin, reason)
          sections.delete(plugin)
          return { ok: false, reason }
        }
        refused.delete(plugin)
        sections.set(plugin, section)
        return { ok: true }
      },
      /** The chat's workspace section for a plugin, checked again by that plugin. */
      resolve(session, plugin) {
        const sel = selected(session)
        const section = sections.get(plugin)
        const w = sel ? store.get(sel.id) : null
        if (!sel || !w || !section || !(plugin in w.sections)) {
          return null
        }
        try {
          return {
            id: sel.id,
            since: sel.since,
            value: section.normalize(w.sections[plugin]) as never,
          }
        } catch (e) {
          // a hand edit, or a plugin whose rules changed: the global config applies
          k.logger.warn(
            `workspace ${sel.id}: section ${plugin} is invalid (${(e as Error).message})`,
          )
          return null
        }
      },
      /** Listen for saved or deleted workspaces. */
      onChange(fn) {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
    }
    k.services.provide('workspace', service)

    // new chats start with the default workspace (the pick is an ordinary workspace.select, so the
    // chat can change it, and its own later events still win over it)
    k.events.on('session', (e: PluginEvent) => {
      const id = store.getDefault()
      if (!id || !newUserChat(e)) {
        return
      }
      try {
        k.log.append(e.session, 'workspace.select', { workspace: id })
      } catch (err) {
        k.logger.warn(
          `default workspace "${id}" not applied to ${e.session}: ${(err as Error).message}`,
        )
      }
    })

    // the user's pick: {workspace: id|null} (null: none)
    k.events.acceptUser('workspace.select', {
      /** Only a saved workspace id, or null. */
      validate(p: { workspace?: unknown }) {
        const keys = Object.keys(p || {})
        if (keys.length !== 1 || keys[0] !== 'workspace') {
          throw new Error('payload must be {workspace: id|null}')
        }
        if (p.workspace !== null && !(typeof p.workspace === 'string' && store.get(p.workspace))) {
          throw new Error(`no workspace "${String(p.workspace)}"`)
        }
      },
    })

    /**
     * Check every registered section of a body `{title?, sections}`; sections of plugins that are not
     * registered here are kept as they are.
     */
    const clean = (body: { sections?: unknown }): Record<string, unknown> => {
      const given = body.sections
      if (!given || typeof given !== 'object' || Array.isArray(given)) {
        throw new Error('sections must be an object {plugin: section}')
      }
      const out: Record<string, unknown> = {}
      for (const [plugin, v] of Object.entries(given)) {
        if (!PLUGIN_RE.test(plugin)) {
          throw new Error(`bad plugin id "${plugin}"`)
        }
        if (v === null) {
          continue // null removes a section
        }
        const s = sections.get(plugin)
        try {
          out[plugin] = s ? s.normalize(v) : v
        } catch (e) {
          throw new Error(`${plugin}: ${(e as Error).message}`)
        }
      }
      return out
    }

    // GET -> {workspaces: [{id, title, updated, sections}], plugins: [{plugin, version, label, ok, reason}]}
    k.http.route('GET', '/workspaces', (req, res) => {
      sendJson(res, {
        workspaces: store.list().map(([id, w]) => ({ id, ...w })),
        default: store.getDefault(),
        plugins: [
          ...[...sections].map(([plugin, s]) => ({
            plugin,
            version: s.version,
            label: s.label ?? plugin,
            ok: true,
          })),
          ...[...refused].map(([plugin, reason]) => ({ plugin, ok: false, reason })),
        ],
        supported: SUPPORTED,
      })
    })

    // PUT {title?, sections} -> the saved workspace (the whole workspace is replaced)
    k.http.route('PUT', '/workspaces/:id', async (req, res, { params, json }) => {
      try {
        const id = checkId(params['id'])
        const body = (await json()) || {}
        const saved = store.put(id, { title: body.title, sections: clean(body) })
        changed(id)
        sendJson(res, { id, ...saved })
      } catch (e) {
        sendJson(res, { error: (e as Error).message }, 400)
      }
    })

    // DELETE -> {ok}; chats that selected it fall back to the global config
    k.http.route('DELETE', '/workspaces/:id', (req, res, { params }) => {
      try {
        const id = checkId(params['id'])
        const ok = store.delete(id)
        if (ok) {
          changed(id)
        }
        sendJson(res, { ok }, ok ? 200 : 404)
      } catch (e) {
        sendJson(res, { error: (e as Error).message }, 400)
      }
    })

    // POST {title?} -> a workspace made from what this chat uses now (each plugin's snapshot)
    k.http.route(
      'POST',
      '/workspaces/:id/from-session/:sid',
      async (req, res, { params, json }) => {
        try {
          const id = checkId(params['id'])
          const sid = params['sid'] ?? ''
          if (!k.log.open(sid)) {
            throw new Error('no such session')
          }
          const body = (await json()) || {}
          const out: Record<string, unknown> = {}
          for (const [plugin, s] of sections) {
            const v = s.snapshot?.(sid)
            if (v !== null && v !== undefined) {
              out[plugin] = s.normalize(v)
            }
          }
          const saved = store.put(id, {
            title: body.title ?? k.log.open(sid)?.title,
            sections: out,
          })
          changed(id)
          sendJson(res, { id, ...saved })
        } catch (e) {
          sendJson(res, { error: (e as Error).message }, 400)
        }
      },
    )

    // GET -> {workspace: id|null}: the workspace new chats start with
    k.http.route('GET', '/default', (req, res) => {
      sendJson(res, { workspace: store.getDefault() })
    })

    // PUT {workspace: id|null} -> {workspace}: set or clear it (chats that already exist keep theirs)
    k.http.route('PUT', '/default', async (req, res, { json }) => {
      try {
        const body = (await json()) || {}
        const id = body.workspace ?? null
        if (id !== null && typeof id !== 'string') {
          throw new Error('workspace must be an id or null')
        }
        store.setDefault(id)
        sendJson(res, { workspace: store.getDefault() })
      } catch (e) {
        sendJson(res, { error: (e as Error).message }, 400)
      }
    })

    // GET -> {workspace: id|null, since}: the chat's pick
    k.http.route('GET', '/sessions/:id', (req, res, { params }) => {
      const sel = selected(params['id'] ?? '')
      sendJson(res, { workspace: sel && store.get(sel.id) ? sel.id : null, since: sel?.since ?? 0 })
    })

    k.assets('ui')
    k.contribute('ui.panel', {
      id: 'workspace',
      title: 'Workspace',
      order: 50,
      module: 'panel.ts',
      icon: '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M9 9v11"/></svg>',
    })
    k.contribute('ui.command', {
      name: 'workspace',
      args: '[id|none]',
      help: 'pick this chat’s workspace, or open the Workspace panel',
      usage:
        '```\n/workspace            open the panel\n/workspace myproject  use the workspace "myproject" in this chat\n/workspace none       use the global settings\n```',
      module: 'command.ts',
    })
  },
}
