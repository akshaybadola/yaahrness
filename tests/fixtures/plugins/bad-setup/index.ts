/**
 * Test fixture: a plugin whose setup registers a tool, route, service, policy and subscription and
 * then throws. The kernel must roll all of it back.
 *
 * Example:
 *   boot({ plugins: ['bad-setup'] })  // plugin status "failed", no leftovers
 */
import type { Plugin, PluginApi } from '../../../../sdk/types.ts'

/** `provide` for a name outside the SDK's service registry (what this fixture registers). */
type AnyProvide = (name: string, impl: object) => void

const plugin: Plugin = {
  /** Registers one of everything, then throws, so the kernel must roll all of it back. */
  setup(k: PluginApi) {
    k.tools.register({ name: 'bad_tool', run: () => 'x' })
    k.http.route('GET', '/x', () => {})
    ;(k.services.provide as AnyProvide)('badsvc', {})
    k.policy.add({ id: 'bad', check: () => ({ allow: 'bad' }) })
    k.events.on('user', () => {})
    throw new Error('boom')
  },
}

export default plugin
