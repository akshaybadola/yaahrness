export default { setup(k) {
  k.tools.register({ name: 'bad_tool', run: () => 'x' })
  k.http.route('GET', '/x', () => {})
  k.services.provide('badsvc', {})
  k.policy.add({ id: 'bad', check: () => 'allow' })
  k.events.on('user', () => {})
  throw new Error('boom') } }
