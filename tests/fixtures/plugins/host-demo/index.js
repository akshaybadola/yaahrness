/**
 * Test fixture: an async-safe plugin that behaves the same in-process and in a plugin host.
 *
 * Example:
 *   config plugins.runtime = {"host-demo": "host:demo"}
 *   dispatch hd_info {} -> {"remote": true, "secret": "s3", "pid": 1234, "fsDenied": true}
 */
import fs from 'node:fs'

export default {
  /** Register tools, a service, a policy, a context block, a route and a subscription. */
  async setup(k) {
    const seen = []
    const listeners = []
    await k.services.provide('host-demo', {
      /** Add two numbers. */
      add: (a, b) => a + b,
      /** Remember a callback and call it right away. */
      onTick: async (fn) => {
        listeners.push(fn)
        return fn('tick')
      },
    })
    await k.events.on('host-demo.ping', (ev) => {
      seen.push(ev.payload.n)
      return k.log.append(ev.session, 'host-demo.pong', { n: ev.payload.n })
    })
    await k.policy.add({
      id: 'host-demo-deny',
      /** Deny hd_forbidden. */
      check: ({ call }) =>
        call.name === 'hd_forbidden' ? { deny: 'host-demo says no' } : undefined,
    })
    await k.context.add({
      id: 'host-demo',
      /** Context text computed per session. */
      system: async (session) => `host-demo context for ${session}`,
    })
    await k.http.route('POST', '/echo', async (req, res, ctx) => {
      const body = await ctx.json()
      res.writeHead(201, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ got: body, q: ctx.query.get('q') }))
    })
    await k.tools.register({
      name: 'hd_info',
      description: 'Where am I running',
      /** Report runtime facts. */
      run: async () => {
        let fsDenied = false
        try {
          fs.readFileSync('/etc/hostname')
        } catch (e) {
          fsDenied = e.code === 'ERR_ACCESS_DENIED'
        }
        return JSON.stringify({
          remote: Boolean(k.remote),
          secret: k.env('HOST_DEMO_KEY'),
          other: process.env.OTHER_SECRET || null,
          pid: process.pid,
          fsDenied,
          seen,
        })
      },
    })
    await k.tools.register({
      name: 'hd_slow',
      description: 'Wait until cancelled',
      /** Resolve when aborted or after 5 s. */
      run: (args, ctx) =>
        new Promise((resolve) => {
          const t = setTimeout(() => resolve('finished'), 5000)
          ctx.signal.addEventListener('abort', () => {
            clearTimeout(t)
            resolve({ aborted: true, content: 'stopped' })
          })
        }),
    })
    await k.tools.register({
      name: 'hd_forbidden',
      description: 'Always denied by the policy',
      tier: 'READ',
      /** Never runs. */
      run: () => 'ran',
    })
    await k.tools.register({
      name: 'hd_service',
      description: 'Call the optional echo-svc service',
      /** Use a service through the remote k. */
      run: async () => {
        const svc = await k.services.optional('echo-svc')
        return svc ? String(await svc.shout('hi')) : 'none'
      },
    })
  },
}
