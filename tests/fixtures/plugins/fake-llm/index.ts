/**
 * Test fixture: a scripted fake "llm" service, so agent tests never call a real model.
 *
 * Example:
 *   globalThis.__llm.script.push({ content: 'hi' })
 *   globalThis.__llm.script.push({ toolCalls: [{ id: 'c1', name: 'bash', arguments: '{"command":"ls"}' }] })
 *   // each stream() call consumes one step; globalThis.__llm.requests records what was asked
 */
import type { Plugin, PluginApi } from '../../../../sdk/types.ts'
import type { LlmDelta, LlmStreamArgs } from '../../../../sdk/services.ts'

/** One scripted answer. */
interface Step {
  content?: string
  toolCalls?: Array<{ id: string; name: string; arguments: string }>
  thinkingBlocks?: unknown[]
  /** wait this many ms (or until aborted) first */
  wait?: number
  /** throw this message instead of answering */
  throw?: string
  /** the usage to report (default: {total_tokens: 1}) */
  usage?: Record<string, unknown>
  /** the model's context window to report (tokens) */
  contextWindow?: number
}

/** The test's handle: steps to answer with (or functions of the request) and what was asked. */
interface Script {
  script: Array<Step | ((req: LlmStreamArgs) => Step | Promise<Step>)>
  requests: unknown[]
}

const plugin: Plugin = {
  /** Provides a scripted "llm" service driven by `globalThis.__llm`. */
  setup(k: PluginApi) {
    k.services.provide('llm', {
      /** No providers are configured. */
      status: () => ({}),
      /** Pop the next scripted step (content, toolCalls, wait or throw) and stream it. */
      async *stream(req: LlmStreamArgs): AsyncGenerator<LlmDelta> {
        const h = (globalThis as typeof globalThis & { __llm: Script }).__llm
        h.requests.push(JSON.parse(JSON.stringify({ ...req, signal: undefined })))
        const next = h.script.shift() || { content: 'done' }
        const step = typeof next === 'function' ? await next(req) : next
        const wait = step.wait
        if (wait) {
          await new Promise((res) => {
            req.signal?.addEventListener('abort', res)
            setTimeout(res, wait)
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
          usage: step.usage || { total_tokens: 1 },
          ...(step.contextWindow ? { contextWindow: step.contextWindow } : {}),
        }
      },
    })
  },
}

export default plugin
