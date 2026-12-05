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
import { configFrom, createEngine } from './engine.js'
import { checkPayload, mountName, parseRoots, resolveMount } from './mounts.js'

/** Send a JSON response. */
const sendJson = (res, body, status = 200) => {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

export default {
  /**
   * Plugin entry point: creates the engine and wires it to the session lifecycle.
   *
   * @param {object} k  kernel API object
   */
  async setup(k) {
    const egress = k.services.optional('egress')
    const defaultEnvFile = path.join(k.home, 'sandbox.env')
    /** Engine settings: env + defaults, then the plugin config on top. */
    const build = (config) =>
      configFrom(process.env, {
        baseDir: path.resolve(process.env.SANDBOX_DIR || path.join(k.home, 'workspaces')),
        envFile:
          process.env.SANDBOX_ENV_FILE || (fs.existsSync(defaultEnvFile) ? defaultEnvFile : ''),
        ...config,
      })
    const cfg = build(k.config)
    // what it runs with (env + defaults + config), for the configuration editor
    k.settings.effective(() => {
      const { baseDir, envFile, nft, nsenter, podman, ...shown } = cfg
      return shown
    })
    let roots = parseRoots(k.config.mountRoots)
    // fields marked apply: live|sandbox in plugin.json change without a kernel restart; the engine
    // reads cfg on each run, so running containers keep old settings until restarted
    k.settings.onChange((config) => {
      const nextRoots = parseRoots(config.mountRoots)
      Object.assign(cfg, build(config))
      roots = nextRoots
    })
    /** The session's requested data folders (newest `sandbox-podman.mounts` event). */
    const requested = (session) =>
      k.log.latest(session, 'sandbox-podman.mounts')?.payload.mounts || []
    /** Resolved data folders; one that no longer resolves is left out (and logged). */
    const mountsFor = async (session) => {
      const out = []
      for (const m of requested(session)) {
        try {
          out.push(await resolveMount(roots, m))
        } catch (e) {
          k.logger.warn(
            `data folder ${m.root}:${m.path || ''} of ${session} left out: ${e.message}`,
          )
        }
      }
      return out
    }
    const engine = createEngine(cfg, { egress, log: k.logger, mountsFor })
    // capabilities().console is known once node-pty has loaded (or failed to)
    await engine.ptyReady
    k.services.provide('sandbox', engine)

    // per-session read-only data folders, chosen by the user (UI or an approved tool of another plugin)
    k.events.acceptUser('sandbox-podman.mounts', { validate: (p) => checkPayload(roots, p) })

    // GET -> {dir, roots: [names], mounts: [{root, path, as, ok, error?}]}
    k.http.route('GET', '/sessions/:id/mounts', async (req, res, { params }) => {
      const mounts = []
      for (const m of requested(params.id)) {
        try {
          const r = await resolveMount(roots, m)
          mounts.push({ root: r.root, path: r.path, as: r.as, ok: true })
        } catch (e) {
          mounts.push({ ...m, ok: false, error: e.message })
        }
      }
      sendJson(res, { dir: cfg.mountDir, roots: [...roots.keys()], mounts })
    })

    // GET ?path= -> sub-folders of a root, for picking a data folder: {root, path, dirs: [name]}
    k.http.route('GET', '/roots/:root', async (req, res, { params, query }) => {
      try {
        const r = await resolveMount(roots, { root: params.root, path: query.path || '' })
        const ents = await fs.promises.readdir(r.host, { withFileTypes: true })
        const dirs = ents
          .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
          .map((d) => d.name)
          .sort()
          .slice(0, 500)
        sendJson(res, { root: r.root, path: r.path, dirs })
      } catch (e) {
        sendJson(res, { error: e.message }, 400)
      }
    })

    k.context.add({
      id: 'sandbox-podman.mounts',
      requiresTools: true,
      /** Lists the session's read-only data folders (empty when there are none). */
      system: (session) => {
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
    k.lifecycle.on('session.deleted', (id) => engine.destroy(id))
    // archived: stop the container, keep the workspace for a restore
    k.lifecycle.on('session.archived', (id) => engine.release(id))
    // a fork continues from the parent's CURRENT workspace (a copy, not the state at the fork point)
    k.lifecycle.on('session.forked', (parent, child) => engine.fork(parent, child))
    engine.cleanupStale().catch(() => {})
    k.onStop(() => engine.stop())
  },
}
