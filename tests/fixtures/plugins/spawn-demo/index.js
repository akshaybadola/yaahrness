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
export default {
  /**
   * Register the tools.
   *
   * @param {object} k  kernel API object
   */
  async setup(k) {
    const sandbox = await k.services.get('sandbox')
    const procs = new Map() // session -> {proc, buf, waiters}
    /** The session's running `cat`, started on first use. */
    const proc = async (session) => {
      if (!procs.has(session)) {
        const p = await sandbox.spawn(session, ['cat'])
        const st = { proc: p, buf: '', waiters: [] }
        p.stdout.on('data', (d) => {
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
      return procs.get(session)
    }
    const obj = { type: 'object', properties: {} }
    k.tools.register({
      name: 'sd_echo',
      description: 'echo a line through the spawned process',
      parameters: obj,
      tier: 'READ',
      run: async (a, ctx) => {
        const st = await proc(ctx.session)
        const line = new Promise((resolve) => st.waiters.push(resolve))
        st.proc.stdin.write(`${a.text}\n`)
        return { content: await line }
      },
    })
    k.tools.register({
      name: 'sd_stop',
      description: 'kill the spawned process',
      parameters: obj,
      tier: 'READ',
      run: async (a, ctx) => {
        const st = procs.get(ctx.session)
        procs.delete(ctx.session)
        st.proc.kill()
        return { content: String(await st.proc.exited) }
      },
    })
    k.tools.register({
      name: 'sd_blob',
      description: 'store and read back a blob',
      parameters: obj,
      tier: 'READ',
      run: async (a) => {
        const blob = await k.log.blobs.put(a.text)
        const back = await k.log.blobs.getText(blob)
        return { content: JSON.stringify({ blob, back }) }
      },
    })
  },
}
