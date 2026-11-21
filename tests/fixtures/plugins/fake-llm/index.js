/**
 * Test fixture: a scripted fake "llm" service, so agent tests never call a real model.
 *
 * Example:
 *   globalThis.__llm.script.push({ content: 'hi' })
 *   globalThis.__llm.script.push({ toolCalls: [{ id: 'c1', name: 'bash', arguments: '{"command":"ls"}' }] })
 *   // each stream() call consumes one step; globalThis.__llm.requests records what was asked
 */
// globalThis.__llm = { script: [ (req) => ({content, toolCalls:[{id,name,arguments}]}) | {content,...} ], requests: [] }
export default {
  /** Provides a scripted "llm" service driven by `globalThis.__llm`. */
  setup(k) {
    k.services.provide('llm', {
      /** No providers are configured. */
      status: () => ({}),
      /** Pop the next scripted step (content, toolCalls, wait or throw) and stream it. */
      async *stream(req) {
        const h = globalThis.__llm
        h.requests.push(JSON.parse(JSON.stringify({ ...req, signal: undefined })))
        let step = h.script.shift() || { content: 'done' }
        if (typeof step === 'function') {
          step = await step(req)
        }
        if (step.wait) {
          await new Promise((res) => {
            req.signal?.addEventListener('abort', res)
            setTimeout(res, step.wait)
          })
        }
        if (step.throw) {
          throw new Error(step.throw)
        }
        if (step.content) {
          yield { content: step.content, reasoning: '' }
        }
        yield {
          toolCalls: step.toolCalls || [],
          thinkingBlocks: step.thinkingBlocks || [],
          usage: { total_tokens: 1 },
        }
      },
    })
  },
}
