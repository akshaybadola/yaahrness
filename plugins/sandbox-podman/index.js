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

export default {
  /**
   * Plugin entry point: creates the engine and wires it to the session lifecycle.
   *
   * @param {object} k  kernel API object
   */
  setup(k) {
    const egress = k.services.optional('egress')
    const defaultEnvFile = path.join(k.home, 'sandbox.env')
    const cfg = configFrom(process.env, {
      baseDir: path.resolve(process.env.SANDBOX_DIR || path.join(k.home, 'workspaces')),
      envFile:
        process.env.SANDBOX_ENV_FILE || (fs.existsSync(defaultEnvFile) ? defaultEnvFile : ''),
      ...k.config,
    })
    // what it runs with (env + defaults + config), for the configuration editor
    k.settings.effective(() => {
      const { baseDir, envFile, nft, nsenter, podman, ...shown } = cfg
      return shown
    })
    const engine = createEngine(cfg, { egress, log: k.logger })
    k.services.provide('sandbox', engine)
    k.lifecycle.on('session.deleted', (id) => engine.destroy(id))
    // a fork continues from the parent's CURRENT workspace (a copy, not the state at the fork point)
    k.lifecycle.on('session.forked', (parent, child) => engine.fork(parent, child))
    engine.cleanupStale().catch(() => {})
    k.onStop(() => engine.stop())
  },
}
