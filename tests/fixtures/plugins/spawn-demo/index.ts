/**
 * TEST-ONLY plugin: echo lines through a long-lived `cat` started with sandbox.spawn, and store
 * and read blobs. The code is the in-process form (streams, `await k.log.blobs.*`); run in a
 * plugin host it checks that kernel/remote.js and kernel/host/remote-k.ts give it the same API.
 *
 * Tools:
 *   sd_echo {text}   -> the same text, read back from the process's stdout
 *   sd_stop {}       -> kills the process; returns its exit code
 *   sd_blob {text}   -> {blob, back}: stored and read back through k.log.blobs
 *
 * Example (tests/remote-spawn.test.mjs):
 *   await b.kernel.tools.dispatch(s, { id: 'c1', name: 'sd_echo', args: { text: 'hi' } })
 */
import type { Plugin, PluginApi, ToolContext } from '../../../../sdk/types.ts'
import type { SandboxProc } from '../../../../sdk/services.ts'

/** A session's `cat`: its process, unread output and who waits for the next line. */
interface Proc {
  proc: SandboxProc
  buf: string
  waiters: Array<(line: string) => void>
}

const plugin: Plugin = {
  /** Register the tools. */
  async setup(k: PluginApi) {
    const sandbox = await k.services.get('sandbox')
    const procs = new Map<string, Proc>()
    /** The session's running `cat`, started on first use. */
    const proc = async (session: string): Promise<Proc> => {
      let st = procs.get(session)
      if (!st) {
        if (!sandbox.spawn) {
          throw new Error('the sandbox cannot spawn')
        }
        const p = await sandbox.spawn(session, ['cat'])
        const fresh: Proc = { proc: p, buf: '', waiters: [] }
        st = fresh
        p.stdout.on('data', (d: Buffer) => {
          const st = fresh
          st.buf += d.toString()
          let i
          while ((i = st.buf.indexOf('\n')) >= 0) {
            const line = st.buf.slice(0, i)
            st.buf = st.buf.slice(i + 1)
            st.waiters.shift()?.(line)
          }
        })
        procs.set(session, st)
      }
      return st
    }
    const obj = { type: 'object', properties: {} }
    k.tools.register({
      name: 'sd_echo',
      description: 'echo a line through the spawned process',
      parameters: obj,
      tier: 'READ',
      /** Write a line and wait for it to come back. */
      run: async (a: { text: string }, ctx: ToolContext) => {
        const st = await proc(ctx.session)
        const line = new Promise<string>((resolve) => st.waiters.push(resolve))
        st.proc.stdin.write(`${a.text}\n`)
        return { content: await line }
      },
    })
    k.tools.register({
      name: 'sd_stop',
      description: 'kill the spawned process',
      parameters: obj,
      tier: 'READ',
      /** Kill the process and report its exit code. */
      run: async (a: unknown, ctx: ToolContext) => {
        const st = procs.get(ctx.session)
        procs.delete(ctx.session)
        if (!st) {
          return { content: 'not running', isError: true }
        }
        st.proc.kill()
        return { content: String(await st.proc.exited) }
      },
    })
    k.tools.register({
      name: 'sd_blob',
      description: 'store and read back a blob',
      parameters: obj,
      tier: 'READ',
      /** Store a blob and read it back. */
      run: async (a: { text: string }) => {
        const blob = await k.log.blobs.put(a.text)
        const back = await k.log.blobs.getText(blob)
        return { content: JSON.stringify({ blob, back }) }
      },
    })
  },
}

export default plugin
