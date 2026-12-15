/**
 * sandbox-podman plugin: implements service "sandbox" (docs/SANDBOX_CONTRACT.md) on rootless
 * Podman, one persistent container per session.
 *
 * Example:
 *   const sandbox = k.services.get('sandbox')
 *   await sandbox.writeFile('s1', 'a.py', 'print(1)')
 *   const r = await sandbox.exec({ session: 's1', argv: ['python3', 'a.py'] })
 *   // r = { stdout: '1\n', stderr: '', exitCode: 0, files: [], ... }
 */
import fs from 'node:fs'
import path from 'node:path'
import type { ServerResponse } from 'node:http'
import type { PluginApi } from '../../sdk/types.ts'
import type { RootsSetting } from '../../sdk/roots.ts'
import { configFrom, createEngine } from './engine.ts'
import type { EngineMount, SlotRefusal } from './engine.ts'
import { checkPayload, mountName, parseRoots, resolveMount } from './mounts.ts'
import { refusedFolder } from '../../sdk/roots.ts'
import { layer, ownVersion } from '../../sdk/workspace.ts'
import type { MountSpec } from './mounts.ts'
import { normalizeLimits, tmpMBOf, toSession } from './limits.ts'
import type { RawLimits } from './limits.ts'

/** The `sandbox-podman` section of a workspace. */
interface Section {
  mounts?: MountSpec[]
  limits?: RawLimits
}

/** plugins.config["sandbox-podman"]: engine overrides (plugin.json settings) and the data roots. */
type Config = Record<string, unknown> & { mountRoots?: RootsSetting }

/** Send a JSON response. */
const sendJson = (res: ServerResponse, body: unknown, status = 200) => {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

export default {
  /** Plugin entry point: creates the engine and wires it to the session lifecycle. */
  async setup(k: PluginApi<Config>) {
    const egress = k.services.optional('egress')
    /** Engine settings: defaults, then the plugin config (config file, shell on top). */
    const build = (config: Config) =>
      configFrom({}, { baseDir: path.join(k.home, 'workspaces'), ...config })
    const cfg = build(k.config)
    // what it runs with (env + defaults + config), for the configuration editor
    k.settings.effective(() => {
      const { baseDir, envFile, nft, nsenter, podman, ...shown } = cfg
      return shown
    })
    // the harness data dir (API token, sessions, plugin data) and the config file (API keys) are
    // never mounted, whatever the roots allow; folders that only contain them may still be browsed
    /** Why a host folder may not be mounted (null: it may). */
    const refused = (host: string) =>
      refusedFolder(host, { home: k.home, configPath: k.configPath })
    /** Why a host folder may not even be listed: inside the data dir, or the config file. */
    const unlistable = (host: string) => {
      const why = refused(host)
      return why && why !== 'it contains the harness data dir' ? why : null
    }
    /** Warn about roots that hold the data dir or the config file (those folders stay refused). */
    const warnRoots = (r: Map<string, string>) => {
      for (const [name, p] of r) {
        const why = refused(p)
        if (why) {
          k.logger.warn(
            `data folder root ${name} (${p}): ${why}; that folder is never mounted, only folders inside it that do not hold the data dir or the config file`,
          )
        }
      }
    }
    let roots = parseRoots(k.config.mountRoots)
    warnRoots(roots)
    // fields marked apply: live|sandbox in plugin.json change without a kernel restart; the engine
    // reads cfg on each run, so running containers keep old settings until restarted
    k.settings.onChange((config: Config) => {
      const nextRoots = parseRoots(config.mountRoots)
      warnRoots(nextRoots)
      Object.assign(cfg, build(config))
      roots = nextRoots
    })
    // workspaces (optional): data folders and limits of the chat's workspace are one more layer
    const workspace = k.services.optional('workspace')
    /** The workspace's section for a chat, or null. */
    const sectionOf = (session: string) =>
      workspace?.resolve<Section>(session, 'sandbox-podman') ?? null
    /**
     * The session's requested data folders: the chat's newest `sandbox-podman.mounts` event, unless
     * a workspace was picked after it (sdk/workspace.ts layer).
     */
    const requested = (session: string): MountSpec[] => {
      const l = layer<{ mounts?: MountSpec[] }>(
        k.log.latest(session, 'sandbox-podman.mounts'),
        sectionOf(session),
      )
      return l.value?.mounts || []
    }
    /** Resolved data folders; one that no longer resolves is left out (and logged). */
    const mountsFor = async (session: string): Promise<EngineMount[]> => {
      const out: EngineMount[] = []
      for (const m of requested(session)) {
        try {
          out.push(await resolveMount(roots, m, refused))
        } catch (e) {
          k.logger.warn(
            `data folder ${m.root}:${m.path || ''} of ${session} left out: ${(e as Error).message}`,
          )
        }
      }
      return out
    }
    // limits on running sandboxes (plugins/slots; absent: no limit)
    const slots = k.services.optional('slots')
    /** A chat's title (the label of its slot, named when another chat is refused). */
    const titleOf = (session: string) => k.log.open(session)?.title
    /** A start was refused for want of a slot: say so in the chat, with who holds them. */
    const onBusy = (session: string, r: SlotRefusal) => {
      k.log.append(session, 'sandbox-podman.busy', {
        scope: r.scope,
        limit: r.limit,
        // other users' chats are never named (the gateway answers scope "machine" without them)
        holders:
          r.scope === 'user'
            ? r.busy.map((b) => ({ session: b.holder, title: b.label || '' }))
            : [],
      })
    }
    const engine = createEngine(cfg, {
      egress,
      log: k.logger,
      mountsFor,
      /** The workspace limits of a chat for the engine, or none. */
      limitsFor: (session) => {
        const lim = sectionOf(session)?.value.limits
        return lim ? toSession(lim) : undefined
      },
      slots,
      slotLabel: titleOf,
      onBusy,
    })
    // capabilities().console is known once node-pty has loaded (or failed to)
    await engine.ptyReady
    k.services.provide('sandbox', engine)

    /** Operator's global values: the ceiling of a workspace in a managed kernel. */
    const ceiling = () => ({
      managed: k.managed,
      global: {
        memory: cfg.memory,
        cpus: cfg.cpus,
        pids: cfg.pids,
        timeoutMs: cfg.timeoutMs,
        maxTimeoutMs: cfg.maxTimeoutMs,
        maxDirMB: cfg.maxDirBytes / 1048576,
        shmMB: 64,
        maxFileMB: 1024,
        nofile: 1024,
        tmpMB: tmpMBOf(cfg.tmpfs),
        idleMin: cfg.idleMs / 60_000,
        maxOutputKB: cfg.maxOutput / 1024,
        maxReadMB: cfg.maxReadBytes / 1048576,
      },
      gpuDevice: cfg.gpuDevice,
    })
    const registered = workspace?.register('sandbox-podman', {
      version: ownVersion(import.meta.url),
      label: 'Data folders and limits',
      /** `{mounts?: [{root, path, as?}], limits?: {...}}`, checked against the roots and limits. */
      normalize(v: unknown) {
        const o = v as Section | null
        if (!o || typeof o !== 'object' || Array.isArray(o)) {
          throw new Error('expected {mounts?, limits?}')
        }
        for (const key of Object.keys(o)) {
          if (key !== 'mounts' && key !== 'limits') {
            throw new Error(`unknown key ${key}`)
          }
        }
        const out: Section = {}
        if (o.mounts !== undefined) {
          checkPayload(roots, { mounts: o.mounts })
          out.mounts = o.mounts.map((m) => ({
            root: m.root,
            path: m.path ?? '',
            ...(m.as ? { as: m.as } : {}),
          }))
        }
        if (o.limits !== undefined) {
          out.limits = normalizeLimits(o.limits, ceiling())
        }
        return out
      },
      /** The chat's data folders (a workspace of the same content). */
      snapshot: (session: string) => {
        const mounts = requested(session)
        return mounts.length ? { mounts } : null
      },
    })
    if (registered && !registered.ok) {
      k.logger.warn(`workspaces do not manage this plugin: ${registered.reason}`)
    }

    // per-session read-only data folders, chosen by the user (UI or an approved tool of another plugin)
    k.events.acceptUser('sandbox-podman.mounts', { validate: (p) => checkPayload(roots, p) })

    // GET -> {dir, roots: [names], mounts: [{root, path, as, ok, error?}]}
    k.http.route('GET', '/sessions/:id/mounts', async (req, res, { params }) => {
      const mounts: Array<Record<string, unknown>> = []
      for (const m of requested(params['id'] ?? '')) {
        try {
          const r = await resolveMount(roots, m, refused)
          mounts.push({ root: r.root, path: r.path, as: r.as, ok: true })
        } catch (e) {
          mounts.push({ ...m, ok: false, error: (e as Error).message })
        }
      }
      const from = layer(
        k.log.latest(params['id'] ?? '', 'sandbox-podman.mounts'),
        sectionOf(params['id'] ?? ''),
      )
      sendJson(res, {
        dir: cfg.mountDir,
        roots: [...roots.keys()],
        mounts,
        ...(from.from === 'workspace' ? { workspace: from.workspace } : {}),
      })
    })

    // GET ?path= -> sub-folders of a root, for picking a data folder: {root, path, dirs: [name]}
    k.http.route('GET', '/roots/:root', async (req, res, { params, query }) => {
      try {
        const r = await resolveMount(
          roots,
          { root: params['root'], path: query.get('path') || '' },
          unlistable,
        )
        const ents = await fs.promises.readdir(r.host, { withFileTypes: true })
        const dirs = ents
          .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
          .map((d) => d.name)
          .sort()
          .slice(0, 500)
        sendJson(res, { root: r.root, path: r.path, dirs })
      } catch (e) {
        sendJson(res, { error: (e as Error).message }, 400)
      }
    })

    // POST: stop a chat's container, keeping its files ("Stop that sandbox"; frees its slot)
    k.http.route('POST', '/sessions/:id/release', async (req, res, { params }) => {
      const id = params['id'] ?? ''
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
        return sendJson(res, { error: { message: 'invalid session id' } }, 400)
      }
      await engine.release(id)
      sendJson(res, { ok: true })
    })

    // the busy notice in the chat, with a Stop that sandbox button per holder
    k.assets('ui')
    k.contribute('ui.renderer', {
      kind: 'sandbox-podman.busy',
      module: 'busy.ts',
      merge: true,
    })

    k.context.add({
      id: 'sandbox-podman.mounts',
      requiresTools: true,
      /** Lists the session's read-only data folders (empty when there are none). */
      system: (session: string) => {
        const list = requested(session)
        if (!list.length) {
          return ''
        }
        const lines = list.map((m) => {
          return `- ${cfg.mountDir}/${mountName(m)}`
        })
        return `Read-only data folders in the sandbox (read them in place; write results to ${cfg.workdir}):\n${lines.join('\n')}`
      },
    })
    k.lifecycle.on('session.deleted', (id: string) => engine.destroy(id))
    // archived: stop the container, keep the workspace for a restore
    k.lifecycle.on('session.archived', (id: string) => engine.release(id))
    // a fork continues from the parent's CURRENT workspace (a copy, not the state at the fork point)
    k.lifecycle.on('session.forked', (parent: string, child: string) => engine.fork(parent, child))
    engine.cleanupStale().catch(() => {}) // ignore: housekeeping, retried at the next start
    k.onStop(() => engine.stop())
  },
}
