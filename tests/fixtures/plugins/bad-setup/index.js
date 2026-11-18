/**
 * Test fixture: a plugin whose setup registers a tool, route, service, policy and subscription and
 * then throws. The kernel must roll all of it back.
 *
 * Example:
 *   boot({ plugins: ['bad-setup'] })  // plugin status "failed", no leftovers
 */
export default {
  /** Registers one of everything, then throws, so the kernel must roll all of it back. */
  setup(k) {
    k.tools.register({ name: 'bad_tool', run: () => 'x' })
    k.http.route('GET', '/x', () => {})
    k.services.provide('badsvc', {})
    k.policy.add({ id: 'bad', check: () => 'allow' })
    k.events.on('user', () => {})
    throw new Error('boom')
  },
}
