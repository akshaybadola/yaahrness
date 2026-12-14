/**
 * Entry point of a plugin host process (started by kernel/hosts.ts with Node's permission model).
 * It loads Node plugins on request, gives each a remote `k` (remote-k.js) and relays tool
 * cancellation and shutdown. Talks to the kernel over the Node IPC channel; stdout/stderr go to the
 * kernel log.
 *
 * Example (what the kernel sends):
 *   {"jsonrpc":"2.0","id":1,"method":"plugin.load",
 *    "params":{"plugin":"train-ops","entry":"/…/train-ops/index.js","init":{…}}}
 */
import { pathToFileURL } from 'node:url'
import { Peer } from '../rpc.ts'
import { remoteK } from './remote-k.ts'
import { describeError } from '../errors.ts'
import { forward, SHIM_PORT } from '../netshim.ts'

/** In its own network namespace the host reaches the egress proxy through this forwarder. */
if (process.env.HARNESS_NET_SOCKET) {
  await forward(process.env.HARNESS_NET_SOCKET, SHIM_PORT)
}

/** Per-plugin host bookkeeping: running tool calls and stop callbacks. */
const plugins = new Map()

const peer = new Peer({
  name: `host:${process.env.HARNESS_HOST_GROUP || '?'}`,
  /** Send one message to the kernel. */
  send: (o) => {
    if (process.connected) {
      process.send?.(o)
    }
  },
  methods: {
    /** Import a plugin and run its setup with a remote `k`. */
    'plugin.load': async ({ plugin, entry, init }) => {
      const state: {
        pending: Promise<unknown>[]
        stoppers: Array<() => unknown>
        tools: Map<string, any>
      } = {
        pending: [],
        stoppers: [],
        tools: new Map(),
      }
      plugins.set(plugin, state)
      const mod = await import(pathToFileURL(entry).href)
      const def = mod.default
      const setup = typeof def === 'function' ? def : def?.setup
      if (typeof setup !== 'function') {
        throw new Error('default export must be a function or { setup(k) }')
      }
      const k = remoteK(peer, init, state)
      await setup(k)
      if (def?.teardown) {
        state.stoppers.push(() => def.teardown())
      }
      // registrations made in setup must have reached the kernel before it is marked loaded
      const results = await Promise.allSettled(state.pending)
      state.pending = []
      const bad = results.find((r) => r.status === 'rejected')
      if (bad) {
        throw bad.reason
      }
      return { ok: true }
    },
    /** The kernel cancelled a tool call. */
    'tool.cancel': ({ plugin, call_id: callId }) => {
      plugins.get(plugin)?.tools.get(callId)?.abort()
    },
    /** Run every plugin's stop callbacks and exit. */
    shutdown: async () => {
      for (const s of plugins.values()) {
        for (const fn of s.stoppers.reverse()) {
          try {
            await fn()
          } catch (e) {
            console.error(`stop callback failed:\n${describeError(e).text}`)
          }
        }
      }
      process.exit(0)
    },
  },
})

process.on('message', (m) => peer.receive(m))
process.on('disconnect', () => process.exit(0))
process.on('unhandledRejection', (e) =>
  console.error(`unhandled rejection in a hosted plugin:\n${describeError(e).text}`),
)
/** Plugin console output goes to stderr (shown in the kernel log). */
console.log = (...a) => console.error(...a)
