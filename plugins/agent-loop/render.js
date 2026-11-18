/**
 * render(events, {blobs}) -> OpenAI-style messages. This is the ONLY path from the log to the LLM:
 * anything the model sees was an event first (a test rebuilds every request from the log).
 *
 * Example:
 *   render([
 *     { kind: 'system', payload: { text: 'Be brief.' } },
 *     { kind: 'user', payload: { text: 'hi' } },
 *   ])
 *   // [ {role:'system', content:'Be brief.'}, {role:'user', content:'hi'} ]
 */
const INTERRUPTED = 'Interrupted before it finished.'

/**
 * Turn log events into chat messages. Every tool call is answered (a missing result becomes
 * "Interrupted"), thinking blocks are replayed only inside the current tool loop.
 *
 * @param {object[]} events  events along a session branch
 * @param {{blobs?: object}} [options]  blob store, needed to inline stored images
 * @returns {object[]} OpenAI-style messages
 */
export function render(events, { blobs } = {}) {
  let sys = null
  let lastUser = -1
  events.forEach((e, i) => {
    if (e.kind === 'user') {
      lastUser = i
    }
    if (e.kind === 'system') {
      sys = e
    }
  })
  const results = new Map()
  for (const e of events) {
    if (e.kind === 'tool_result') {
      results.set(e.payload.call_id, e.payload)
    }
  }

  const out = sys?.payload.text ? [{ role: 'system', content: sys.payload.text }] : []
  /** Image reference (data URL string or stored blob) -> data URL. */
  const img = (x) => (typeof x === 'string' ? x : blobs.getDataUrl(x))
  events.forEach((e, i) => {
    const p = e.payload
    if (e.kind === 'user') {
      out.push({
        role: 'user',
        content: p.images?.length
          ? [
              ...(p.text ? [{ type: 'text', text: p.text }] : []),
              ...p.images.map((x) => ({ type: 'image_url', image_url: { url: img(x) } })),
            ]
          : p.text || '',
      })
    } else if (e.kind === 'inject') {
      out.push({
        role: 'user',
        content: `[${p.source || 'system'}${p.event ? ':' + p.event : ''}] ${p.text || JSON.stringify(p.data ?? {})}`,
      })
    } else if (e.kind === 'assistant') {
      const calls = p.tool_calls || []
      if (!p.text && !calls.length) {
        return
      }
      const msg = { role: 'assistant', content: p.text || '' }
      if (calls.length) {
        msg.tool_calls = calls.map((c) => ({
          id: c.id,
          type: 'function',
          function: {
            name: c.name,
            arguments: typeof c.args === 'string' ? c.args : JSON.stringify(c.args ?? {}),
          },
        }))
      }
      // Claude thinking blocks (with signatures) must be replayed inside the current tool loop only
      if (p.thinking_blocks?.length && i > lastUser) {
        msg.thinking_blocks = p.thinking_blocks
      }
      out.push(msg)
      for (const c of calls) {
        // every call is answered, so the provider never sees a dangling one
        const r = results.get(c.id)
        out.push({
          role: 'tool',
          tool_call_id: c.id,
          content: r ? r.content : INTERRUPTED,
          ...(r && !r.ok ? { is_error: true } : {}),
        })
      }
    }
  })
  return out
}
