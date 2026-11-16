import path from 'node:path'
import { configFrom, createEngine } from './engine.js'

// Implements service "sandbox" (docs/SANDBOX_CONTRACT.md) on rootless Podman.
export default {
  setup(k) {
    const egress = k.services.optional('egress')
    const cfg = configFrom(process.env, { baseDir: path.resolve(process.env.SANDBOX_DIR || path.join(k.home, 'workspaces')), ...k.config })
    const engine = createEngine(cfg, { egress })
    k.services.provide('sandbox', engine)
    k.lifecycle.on('session.deleted', (id) => engine.destroy(id))
    // a fork continues from the parent's CURRENT workspace (a copy, not the state at the fork point)
    k.lifecycle.on('session.forked', (parent, child) => engine.cloneWorkspace(parent, child))
    engine.cleanupStale().catch(() => {})
    k.onStop(() => engine.stop())
  },
}
