/**
 * agent-loop plugin: the loop "ask the model -> run its tool calls -> ask again".
 *
 * It reads the conversation from the log (via render.js), streams the model reply, logs it, runs the
 * requested tools through the kernel dispatcher and repeats until the model answers without tool
 * calls (or MAX_STEPS is reached). One run per session at a time.
 *
 * Example:
 *   POST /api/agent-loop/sessions/<id>/message   {"text":"list the files", "settings":{"tools":"auto"}}
 *   const agent = k.services.get('agent')
 *   agent.running(sessionId)                     // false
 *   const { done } = agent.wake(sessionId, settings)   // done is a promise for the whole run
 */
import { render } from './render.js'
import { fail, sendJson } from '../../kernel/util.js'

/** Maximum model/tool round trips per run (a safety net against endless loops). */
const MAX_STEPS = 12

/**
 * Random id that ties streamed deltas to the assistant event logged afterwards.
 *
 * @returns {string}
 */
const newStream = () => Math.random().toString(36).slice(2, 10)

/**
 * Convert raw tool calls from the model into dispatcher calls. Arguments that are not valid JSON
 * (e.g. a cut-off reply) become an `argsError` the model sees as the tool result.
 *
 * @param {{id: string, name: string, arguments?: string}[]} calls
 * @returns {{id: string, name: string, args: object|null, argsRaw?: string, argsError?: string}[]}
 */
function parseCalls(calls) {
  return calls.map((call) => {
    try {
      return { id: call.id, name: call.name, args: JSON.parse(call.arguments || '{}') }
    } catch (error) {
      return {
        id: call.id,
        name: call.name,
        args: null,
        argsRaw: call.arguments,
        argsError: `arguments are not valid JSON (${error.message}) — the reply may have been cut off`,
      }
    }
  })
}

export default {
  /**
   * Plugin entry point: provides the "agent" service and the HTTP routes.
   *
   * @param {object} k  kernel API object
   */
  setup(k) {
    const llm = k.services.get('llm')
    const runs = new Map() // session -> AbortController

    /**
     * Publish the run state ("started" / "finished") as an ephemeral event for the UI.
     *
     * @param {string} session
     * @param {string} state
     * @param {object} [extra]
     */
    const status = (session, state, extra) => k.events.emit(session, 'run', { state, ...extra })

    /**
     * Make sure the log holds the current system prompt (user prompt + plugin context blocks).
     * A new `system` event is appended only when the text changed.
     *
     * @param {string} session
     * @param {object} settings
     * @returns {boolean} whether tools are enabled for this run
     */
    function ensureSystem(session, settings) {
      const toolsOn = settings.tools !== 'off' && k.tools.list().length > 0
      const context = k.context.collect(session, { tools: toolsOn })
      const text = [String(settings.systemPrompt || '').trim(), ...context.map((c) => c.text)]
        .filter(Boolean)
        .join('\n\n')
      const current = k.log.latest(session, 'system')
      if ((current?.payload.text || '') !== text) {
        const sources = context.map((c) => c.id)
        k.log.append(session, 'system', { text, sources }, { actor: 'system' })
      }
      return toolsOn
    }

    /**
     * Tool definitions in the OpenAI function format.
     *
     * @returns {object[]}
     */
    function toolDefinitions() {
      return k.tools.list().map((tool) => ({
        type: 'function',
        function: { name: tool.name, description: tool.description, parameters: tool.parameters },
      }))
    }

    /**
     * Stream one model reply, forwarding text deltas to the UI.
     *
     * @param {string} session
     * @param {object} settings
     * @param {object[]|undefined} tools  tool definitions (undefined = no tools)
     * @param {AbortSignal} signal
     * @returns {Promise<{streamId: string, text: string, reasoning: string, calls: object[],
     *   blocks: object[], usage: any, failure: string|null}>}
     */
    async function streamReply(session, settings, tools, signal) {
      const messages = render(k.log.readAll(session), { blobs: k.log.blobs })
      const reply = {
        streamId: newStream(),
        text: '',
        reasoning: '',
        calls: [],
        blocks: [],
        usage: undefined,
        failure: null,
      }
      try {
        const stream = llm.stream({
          provider: settings.provider,
          model: settings.model,
          effort: settings.effort,
          temperature: settings.temperature,
          messages,
          tools,
          signal,
        })
        for await (const delta of stream) {
          if (delta.toolCalls) {
            reply.calls = delta.toolCalls
            reply.blocks = delta.thinkingBlocks || []
            reply.usage = delta.usage
            continue
          }
          reply.text += delta.content
          reply.reasoning += delta.reasoning || ''
          k.events.emit(session, 'delta', {
            stream: reply.streamId,
            text: delta.content,
            reasoning: delta.reasoning || '',
          })
        }
      } catch (error) {
        if (!signal.aborted) {
          reply.failure = error.message
        }
      }
      return reply
    }

    /**
     * Log the assistant reply (text, reasoning, tool calls, usage, errors).
     *
     * @param {string} session
     * @param {object} settings
     * @param {object} reply  result of streamReply
     * @param {object[]} parsed  result of parseCalls
     * @param {AbortSignal} signal
     */
    function logAssistant(session, settings, reply, parsed, signal) {
      const toolCalls = parsed.map((c) => ({ id: c.id, name: c.name, args: c.args ?? c.argsRaw }))
      const payload = {
        stream: reply.streamId,
        text: reply.text,
        ...(reply.reasoning ? { reasoning: reply.reasoning } : {}),
        ...(parsed.length ? { tool_calls: toolCalls } : {}),
        ...(reply.blocks.length ? { thinking_blocks: reply.blocks } : {}),
        model: settings.model || null,
        ...(reply.usage ? { usage: reply.usage } : {}),
        ...(reply.failure ? { error: reply.failure } : {}),
        ...(signal.aborted ? { aborted: true } : {}),
      }
      k.log.append(session, 'assistant', payload, { actor: 'agent' })
    }

    /**
     * Run the tool calls of one reply. After a cancel, the remaining calls still get a logged
     * call and result so the log stays consistent (every call has a result).
     *
     * @param {string} session
     * @param {object[]} parsed
     * @param {AbortSignal} signal
     */
    async function runTools(session, parsed, signal) {
      for (const call of parsed) {
        if (!signal.aborted) {
          await k.tools.dispatch(session, call, { actor: 'agent', signal })
          continue
        }
        const args = call.args ?? call.argsRaw
        k.log.append(
          session,
          'tool_call',
          { call_id: call.id, name: call.name, args },
          { actor: 'agent' },
        )
        k.log.append(
          session,
          'tool_result',
          { call_id: call.id, ok: false, aborted: true, content: 'Cancelled by the user.' },
          { actor: 'system' },
        )
      }
    }

    /**
     * The agent loop for one run: reply, run tools, repeat.
     *
     * @param {string} session
     * @param {object} settings
     * @param {AbortController} controller  aborted by agent.stop()
     * @returns {Promise<void>}
     */
    async function run(session, settings, controller) {
      const { signal } = controller
      status(session, 'started')
      try {
        const toolsOn = ensureSystem(session, settings)
        const tools = toolsOn ? toolDefinitions() : undefined
        for (let step = 0; step < MAX_STEPS; step += 1) {
          const reply = await streamReply(session, settings, tools, signal)
          const parsed = parseCalls(reply.calls)
          if (reply.text || reply.reasoning || parsed.length || reply.failure) {
            logAssistant(session, settings, reply, parsed, signal)
          }
          if (reply.failure) {
            const failure = { message: reply.failure, where: 'llm' }
            k.log.append(session, 'error', failure, { actor: 'system' })
            break
          }
          if (signal.aborted || !parsed.length) {
            break
          }
          await runTools(session, parsed, signal)
          if (signal.aborted) {
            break
          }
          if (step === MAX_STEPS - 1) {
            const message = `Stopped after ${MAX_STEPS} tool steps.`
            k.log.append(session, 'error', { message, where: 'agent' }, { actor: 'system' })
          }
        }
      } catch (error) {
        const failure = { message: error.message, where: 'agent' }
        k.log.append(session, 'error', failure, { actor: 'system' })
      } finally {
        runs.delete(session)
        status(session, 'finished')
      }
    }

    // service "agent": wake(session, settings) starts a run; one run per session at a time.
    const agent = {
      /**
       * Is a run active in this session?
       *
       * @param {string} session
       * @returns {boolean}
       */
      running: (session) => runs.has(session),

      /**
       * Start a run in the background.
       *
       * @param {string} session
       * @param {object} settings  provider, model, effort, temperature, tools, systemPrompt
       * @returns {{done: Promise<void>}} `done` settles when the run has finished
       * @throws {Error} with status 409 when a run is already active
       */
      wake(session, settings) {
        if (runs.has(session)) {
          const message = 'The agent is already running in this session.'
          throw Object.assign(new Error(message), { status: 409 })
        }
        const controller = new AbortController()
        runs.set(session, controller)
        return { done: run(session, settings, controller) }
      },

      /**
       * Cancel the active run, if any.
       *
       * @param {string} session
       * @returns {boolean} whether a run is still registered
       */
      stop: (session) => {
        runs.get(session)?.abort()
        return runs.has(session)
      },
    }
    k.services.provide('agent', agent)

    /**
     * Merge request settings over the settings of the session's latest user message and
     * normalise them.
     *
     * @param {{settings?: object}} body
     * @param {string} session
     * @returns {{provider: string, model: string, effort: string, temperature: any, tools: string,
     *   systemPrompt: string}}
     */
    function settingsOf(body, session) {
      const last = k.log.latest(session, 'user')?.payload.settings || {}
      const s = { ...last, ...(body.settings || {}) }
      return {
        provider: s.provider === 'openai' ? 'openai' : 'azure',
        model: s.model || '',
        effort: s.effort || '',
        temperature: s.temperature ?? '',
        tools: ['ask', 'auto'].includes(s.tools) ? s.tools : 'off',
        systemPrompt: s.systemPrompt || '',
      }
    }

    /**
     * Find a session or throw a 404 error.
     *
     * @param {string} id
     * @returns {object}
     */
    function ensure(id) {
      const session = k.log.open(id)
      if (!session) {
        throw Object.assign(new Error('No such session'), { status: 404 })
      }
      return session
    }

    // POST {text, images:[dataURL], settings} -> appends the user event, starts the run
    k.http.route('POST', '/sessions/:id/message', async (req, res, { params, json }) => {
      const session = ensure(params.id)
      const body = await json()
      const text = String(body.text || '')
      const images = (body.images || []).slice(0, 8).map((url) => k.log.blobs.putDataUrl(url))
      if (!text && !images.length) {
        return fail(res, 400, 'Empty message')
      }
      if (agent.running(session.id)) {
        return fail(res, 409, 'The agent is already running in this session.')
      }
      const settings = settingsOf(body, session.id)
      const hadUser = !!session.latest('user')
      const payload = { text, ...(images.length ? { images } : {}), settings }
      const event = k.log.append(session.id, 'user', payload, { actor: 'user' })
      if (!hadUser && session.title === 'New chat') {
        const title = (text || 'Image').slice(0, 40)
        k.log.append(session.id, 'meta', { title }, { actor: 'user' })
      }
      agent.wake(session.id, settings)
      sendJson(res, 202, { seq: event.seq })
    })

    // POST {settings?} -> run again without a new user message (used after a fork, or to resume)
    k.http.route('POST', '/sessions/:id/wake', async (req, res, { params, json }) => {
      const session = ensure(params.id)
      agent.wake(session.id, settingsOf(await json(), session.id))
      sendJson(res, 202, { ok: true })
    })

    // POST -> cancel the active run
    k.http.route('POST', '/sessions/:id/stop', (req, res, { params }) => {
      ensure(params.id)
      agent.stop(params.id)
      sendJson(res, 200, { ok: true })
    })

    // GET -> { running }
    k.http.route('GET', '/sessions/:id/status', (req, res, { params }) => {
      ensure(params.id)
      sendJson(res, 200, { running: agent.running(params.id) })
    })

    k.lifecycle.on('session.deleted', (id) => agent.stop(id))
  },
}
