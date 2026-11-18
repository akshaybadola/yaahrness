/**
 * sandbox-podman plugin: implements service "sandbox" (docs/SANDBOX_CONTRACT.md) on rootless
 * Podman, one persistent container per session.
 *
 * Example:
 *   const sandbox = k.services.get('sandbox')
 *   const r = await sandbox.exec({ session: 's1', argv: ['bash', '-c', 'echo hi > a.txt'] })
 *   // r = { stdout, stderr, exitCode: 0, files: [{ path: 'a.txt', size: 3, mime: 'text/plain' }], ... }
 */
import path from 'node:path'
import { configFrom, createEngine } from './engine.js'

export default {
  /**
   * Plugin entry point: creates the engine and wires it to the session lifecycle.
   *
   * @param {object} k  kernel API object
   */
  setup(k) {
    const egress = k.services.optional('egress')
    const cfg = configFrom(process.env, {
      baseDir: path.resolve(process.env.SANDBOX_DIR || path.join(k.home, 'workspaces')),
      ...k.config,
    })
    const engine = createEngine(cfg, { egress })
    k.services.provide('sandbox', engine)
    k.lifecycle.on('session.deleted', (id) => engine.destroy(id))
    // a fork continues from the parent's CURRENT workspace (a copy, not the state at the fork point)
    k.lifecycle.on('session.forked', (parent, child) => engine.cloneWorkspace(parent, child))
    engine.cleanupStale().catch(() => {})
    k.onStop(() => engine.stop())
  },
}
