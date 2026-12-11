/**
 * Test fixture: what a plugin host with `capabilities.net` can reach (tests/netproxy-socket.test.mjs).
 *
 * Example:
 *   dispatch hnet_fetch {url: "http://127.0.0.1:8080/"}   -> {"ok": true, "status": 200, "body": "hello"}
 *   dispatch hnet_tcp   {port: 8080}                       -> {"ok": false, "error": "connect ECONNREFUSED …"}
 */
import net from 'node:net'
import type { Plugin, PluginApi } from '../../../../sdk/types.ts'

/** A string-keyed tool argument object. */
type Args = Record<string, unknown>
const OBJ = { type: 'object', properties: {} }

const plugin: Plugin = {
  /** Register the hnet_* tools. */
  setup(k: PluginApi) {
    k.tools.register({
      name: 'hnet_fetch',
      description: 'GET a URL with fetch (honours the proxy variables)',
      parameters: OBJ,
      /** Fetch args.url and report the status and body. */
      run: async (args: Args) => {
        try {
          const r = await fetch(String(args.url), { signal: AbortSignal.timeout(5000) })
          return JSON.stringify({ ok: true, status: r.status, body: await r.text() })
        } catch (e) {
          return JSON.stringify({ ok: false, error: String((e as Error).cause ?? e) })
        }
      },
    })
    k.tools.register({
      name: 'hnet_tcp',
      description: 'Open a raw TCP connection to 127.0.0.1, around the proxy',
      parameters: OBJ,
      /** Connect to args.port for one second. */
      run: (args: Args) =>
        new Promise<string>((resolve) => {
          const s = net.connect({ host: '127.0.0.1', port: Number(args.port) })
          const done = (o: Record<string, unknown>) => {
            s.destroy()
            resolve(JSON.stringify(o))
          }
          s.setTimeout(1000, () => done({ ok: false, error: 'timeout' }))
          s.on('connect', () => done({ ok: true }))
          s.on('error', (e) => done({ ok: false, error: e.message }))
        }),
    })
  },
}

export default plugin
