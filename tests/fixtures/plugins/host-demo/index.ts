/**
 * Test fixture: an async-safe plugin that behaves the same in-process and in a plugin host.
 *
 * Example:
 *   config plugins.runtime = {"host-demo": "host:demo"}
 *   dispatch hd_info {} -> {"remote": true, "secret": "s3", "pid": 1234, "fsDenied": true}
 */
import fs from 'node:fs'
import type { Plugin, PluginApi, ToolContext } from '../../../../sdk/types.ts'

/* eslint-disable @typescript-eslint/no-explicit-any -- services outside the SDK registry are untyped */

/** `k.services` for names outside the SDK's registry (this fixture's own and echo-svc). */
interface AnyServices {
  provide(name: string, impl: object): unknown
  optional(name: string): any
}

const plugin: Plugin = {
  /** Register tools, a service, a policy, a context block, a route and a subscription. */
  async setup(k: PluginApi) {
    const services = k.services as unknown as AnyServices
    const seen: number[] = []
    const listeners: Array<(s: string) => unknown> = []
    await services.provide('host-demo', {
      /** Add two numbers. */
      add: (a: number, b: number) => a + b,
      /** Remember a callback and call it right away. */
      onTick: async (fn: (s: string) => unknown) => {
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
      system: async (session: string) => `host-demo context for ${session}`,
    })
    // K-4 / K-21 probes: what reaches a hosted route, and what it may answer
    await k.http.route('GET', '/seen-headers', async (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(req.headers))
    })
    await k.http.route('GET', '/page', async (req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/html',
        'Set-Cookie': 'stolen=1; Path=/',
        'Service-Worker-Allowed': '/',
        'Content-Security-Policy': "script-src 'unsafe-inline'",
        'Cache-Control': 'no-store',
      })
      res.end('<script>alert(1)</script>')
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
          fsDenied = (e as NodeJS.ErrnoException).code === 'ERR_ACCESS_DENIED'
        }
        return JSON.stringify({
          remote: Boolean((k as PluginApi & { remote?: unknown }).remote),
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
      run: (args: unknown, ctx: ToolContext) =>
        new Promise<string | { aborted: true; content: string }>((resolve) => {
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
        const svc = await services.optional('echo-svc')
        return svc ? String(await svc.shout('hi')) : 'none'
      },
    })
  },
}

export default plugin
