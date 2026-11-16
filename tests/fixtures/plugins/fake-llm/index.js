// globalThis.__llm = { script: [ (req) => ({content, toolCalls:[{id,name,arguments}]}) | {content,...} ], requests: [] }
export default {
  setup(k) {
    k.services.provide('llm', {
      status: () => ({}),
      async *stream(req) {
        const h = globalThis.__llm
        h.requests.push(JSON.parse(JSON.stringify({ ...req, signal: undefined })))
        let step = h.script.shift() || { content: 'done' }
        if (typeof step === 'function') step = await step(req)
        if (step.wait) await new Promise((res) => { req.signal?.addEventListener('abort', res); setTimeout(res, step.wait) })
        if (step.throw) throw new Error(step.throw)
        if (step.content) yield { content: step.content, reasoning: '' }
        yield { toolCalls: step.toolCalls || [], thinkingBlocks: [], usage: { total_tokens: 1 } }
      },
    })
  },
}
