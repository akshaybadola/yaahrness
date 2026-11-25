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
import { render, rebuildRequest } from './render.js'
import crypto from 'node:crypto'
import { fail, sendJson } from '../../kernel/util.js'
import { describeError } from '../../kernel/errors.js'

/** Maximum model/tool round trips per run (a safety net against endless loops). */
/** Default limit of tool steps per run (config `maxSteps`). */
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

/**
 * One-line description of an event for branch diffs.
 *
 * @param {object} e
 * @returns {string}
 */
function briefOf(e) {
  const p = e.payload || {}
  const text = p.text || p.content || p.name || p.title || ''
  return String(text).slice(0, 120)
}

export default {
  /**
   * Plugin entry point: provides the "agent" service and the HTTP routes.
   *
   * @param {object} k  kernel API object
   */
  setup(k) {
    k.settings.effective(() => ({
      maxSteps: MAX_STEPS,
      defaultProvider: 'azure',
      defaultTools: 'off',
      ...k.config,
    }))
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
     * @returns {Promise<boolean>} whether tools are enabled for this run
     */
    async function ensureSystem(session, settings) {
      const toolsOn = settings.tools !== 'off' && k.tools.list().length > 0
      const context = await k.context.collect(session, { tools: toolsOn })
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
     * Make sure the log holds the tool definitions offered to the model. A `tools` event is
     * appended only when they changed (a plugin was enabled, upgraded or removed).
     *
     * @param {string} session
     * @returns {object[]} the definitions
     */
    function ensureTools(session) {
      const tools = toolDefinitions()
      const hash = crypto.createHash('sha256').update(JSON.stringify(tools)).digest('hex')
      if (k.log.latest(session, 'tools')?.payload.hash !== hash) {
        k.log.append(session, 'tools', { hash, tools }, { actor: 'system' })
      }
      return tools
    }

    /**
     * Model parameters of a request (logged in `request` events).
     *
     * @param {object} settings
     * @returns {{provider: string, model: string, effort: string, temperature: any}}
     */
    function paramsOf(settings) {
      return {
        provider: settings.provider,
        model: settings.model,
        effort: settings.effort,
        temperature: settings.temperature,
      }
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
      const params = paramsOf(settings)
      // logged BEFORE the call: the request is rebuildable even if the call fails or the kernel dies
      k.log.append(session, 'request', { ...params, tools: !!tools }, { actor: 'agent' })
      const reply = {
        streamId: newStream(),
        text: '',
        reasoning: '',
        calls: [],
        blocks: [],
        usage: undefined,
        timing: undefined,
        contextWindow: undefined,
        failure: null,
      }
      const t0 = Date.now()
      let tFirst = 0
      try {
        const stream = llm.stream({
          ...params,
          messages,
          tools,
          signal,
        })
        for await (const delta of stream) {
          if (delta.toolCalls) {
            reply.calls = delta.toolCalls
            reply.blocks = delta.thinkingBlocks || []
            reply.usage = delta.usage
            reply.contextWindow = delta.contextWindow
            if (delta.timings) {
              reply.timing = { server: delta.timings }
            }
            continue
          }
          tFirst ||= Date.now()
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
          const d = describeError(error)
          reply.failure =
            d.hint && !error.message.includes(d.hint)
              ? `${error.message} — ${d.hint}`
              : error.message
          reply.failureDetail = { chain: d.chain, code: d.code, hint: d.hint }
          k.logger.error(`model call failed in session ${session}`, error)
        }
      }
      const end = Date.now()
      reply.timing = {
        ...reply.timing,
        totalMs: end - t0,
        ...(tFirst ? { ttftMs: tFirst - t0 } : {}),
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
        ...(reply.timing ? { timing: reply.timing } : {}),
        ...(reply.contextWindow ? { context_window: reply.contextWindow } : {}),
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
     * Rolling summary: when the rendered context exceeds `summarize.triggerMessages`, ask the
     * model to summarize everything before the last `summarize.keepMessages` messages and log
     * it as a `summary` event (render.js then uses it in place of those events). The cut is
     * placed on a `user` or `inject` event so no tool loop is split. Off unless
     * `summarize.enabled`.
     *
     * @param {string} session
     * @param {object} settings
     * @param {AbortSignal} signal
     */
    async function maybeSummarize(session, settings, signal) {
      const conf = { triggerMessages: 60, keepMessages: 20, ...(k.config?.summarize || {}) }
      if (!conf.enabled) {
        return
      }
      const events = k.log.readAll(session)
      const msgs = render(events, { blobs: k.log.blobs })
      if (msgs.length <= conf.triggerMessages) {
        return
      }
      const prev = events.findLast((e) => e.kind === 'summary')
      const live = events.filter((e) => !prev || e.seq > prev.payload.upto)
      // walk back from the end to the earliest user/inject boundary that keeps <= keepMessages
      let cut = -1
      for (let i = live.length - 1; i > 0; i -= 1) {
        if (!['user', 'inject'].includes(live[i].kind)) {
          continue
        }
        if (render(live.slice(i), { blobs: k.log.blobs }).length > conf.keepMessages) {
          break
        }
        cut = i
      }
      if (cut <= 0) {
        return
      }
      const upto = live[cut - 1].seq
      const older = render(
        events.filter((e) => e.seq <= upto),
        { blobs: k.log.blobs },
      )
      const ask = [
        ...older.filter((m) => m.role !== 'system'),
        {
          role: 'user',
          content:
            'Summarize the conversation so far for your own later use: goals, decisions, facts ' +
            'learned (ids, numbers, paths), actions taken and their results, open questions. ' +
            'Be specific and brief. Reply with the summary only.',
        },
      ]
      let text = ''
      let usage
      for await (const delta of llm.stream({ ...paramsOf(settings), messages: ask, signal })) {
        if (delta.toolCalls) {
          usage = delta.usage
        } else {
          text += delta.content || ''
        }
      }
      // the summary call is logged like a process plugin's llm.complete (never rendered)
      k.log.append(
        session,
        'llm_call',
        {
          purpose: 'summary',
          request: { ...paramsOf(settings), messages: ask },
          response: { content: text, usage },
        },
        { actor: 'agent' },
      )
      if (text.trim()) {
        k.log.append(
          session,
          'summary',
          { upto, text: text.trim(), model: settings.model || null },
          { actor: 'agent' },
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
      k.logger.info(`run started in session ${session}`, {
        provider: settings.provider || '-',
        model: settings.model || '-',
        tools: settings.tools || '-',
      })
      const runT0 = Date.now()
      try {
        const toolsOn = await ensureSystem(session, settings)
        const tools = toolsOn ? ensureTools(session) : undefined
        const maxSteps = settings.maxSteps || Number(k.config?.maxSteps) || MAX_STEPS
        for (let step = 0; step < maxSteps; step += 1) {
          await maybeSummarize(session, settings, signal)
          const reply = await streamReply(session, settings, tools, signal)
          const parsed = parseCalls(reply.calls)
          if (reply.text || reply.reasoning || parsed.length || reply.failure) {
            logAssistant(session, settings, reply, parsed, signal)
          }
          if (reply.failure) {
            const failure = { message: reply.failure, where: 'llm', ...(reply.failureDetail || {}) }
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
          if (step === maxSteps - 1) {
            const message = `Stopped after ${maxSteps} tool steps.`
            k.log.append(session, 'error', { message, where: 'agent' }, { actor: 'system' })
          }
        }
      } catch (error) {
        const d = describeError(error)
        k.logger.error(`agent run failed in session ${session}`, error)
        const failure = {
          message: d.message,
          where: 'agent',
          chain: d.chain,
          hint: d.hint,
          stack: error.stack,
        }
        k.log.append(session, 'error', failure, { actor: 'system' })
      } finally {
        runs.delete(session)
        k.logger.info(`run finished in session ${session} after ${Date.now() - runT0} ms`)
        status(session, 'finished')
        setImmediate(() => drain(session)) // queued wakes run after this one
      }
    }

    const queues = new Map() // session -> [{payload, settings}] (in memory: a lost wake is re-fired by its source)

    /**
     * Start a run (caller has checked that none is active).
     *
     * @param {string} session
     * @param {object} settings
     * @returns {{done: Promise<void>}}
     */
    function start(session, settings) {
      const controller = new AbortController()
      runs.set(session, controller)
      return { done: run(session, settings, controller) }
    }

    /**
     * If the session is idle, log the next queued `inject` event and run the agent on it.
     * The event is appended only now, so it never lands between a tool call and its result.
     *
     * @param {string} session
     */
    function drain(session) {
      const queue = queues.get(session)
      if (runs.has(session) || !queue?.length) {
        return
      }
      const { payload, settings } = queue.shift()
      if (!queue.length) {
        queues.delete(session)
      }
      const actor = payload.source === 'user' ? 'user' : 'watchdog'
      k.log.append(session, 'inject', payload, { actor })
      start(session, settings || settingsOf({}, session))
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
        return start(session, settings)
      },

      /**
       * Queue an event for the agent (watchdog alerts, scheduled jobs). It is logged as an
       * `inject` event and the agent runs on it as soon as the session is idle; an identical
       * event (same source, event and run_id) already waiting is not queued twice.
       *
       * @param {string} session
       * @param {{source: string, event?: string, run_id?: string, text?: string, data?: any}} payload
       * @param {object} [settings]  run settings (default: those of the last user message)
       * @returns {{queued: boolean, position: number, duplicate?: boolean}}
       */
      inject(session, payload, settings) {
        if (!payload?.source) {
          throw Object.assign(new Error('inject needs a source'), { status: 400 })
        }
        const queue = queues.get(session) || []
        const key = (p) => `${p.source}|${p.event || ''}|${p.run_id || ''}`
        if (queue.some((q) => key(q.payload) === key(payload))) {
          return { queued: true, position: queue.length, duplicate: true }
        }
        queue.push({ payload, settings })
        queues.set(session, queue)
        const position = queue.length
        drain(session)
        return { queued: runs.has(session) && queues.has(session), position }
      },

      /** Number of queued events for a session. */
      queued: (session) => queues.get(session)?.length || 0,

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
      // layers: server defaults (plugin config) < latest message settings < per-session override
      // (an `agent-loop.settings` event) < this request
      const override = k.log.latest(session, 'agent-loop.settings')?.payload || {}
      const d = k.config || {}
      const s = { ...last, ...override, ...(body.settings || {}) }
      const cap = Number(d.maxStepsCap) || 50
      const steps = Number(s.maxSteps) || Number(d.maxSteps) || MAX_STEPS
      const provider = s.provider || d.defaultProvider
      const tools = s.tools ?? d.defaultTools
      return {
        provider: provider === 'openai' ? 'openai' : 'azure',
        model: s.model || d.defaultModel || '',
        effort: s.effort || '',
        temperature: s.temperature ?? '',
        tools: ['ask', 'auto'].includes(tools) ? tools : 'off',
        systemPrompt: s.systemPrompt || d.systemPrompt || '',
        maxSteps: Math.max(1, Math.min(steps, cap)),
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

    // POST {source, event?, run_id?, text?, data?, settings?} -> queue an inject event (watchdogs, schedulers)
    k.http.route('POST', '/sessions/:id/inject', async (req, res, { params, json }) => {
      const session = ensure(params.id)
      const { settings, ...payload } = await json()
      const result = agent.inject(
        session.id,
        payload,
        settings ? settingsOf({ settings }, session.id) : undefined,
      )
      sendJson(res, 202, result)
    })

    // POST -> cancel the active run
    k.http.route('POST', '/sessions/:id/stop', (req, res, { params }) => {
      ensure(params.id)
      agent.stop(params.id)
      sendJson(res, 200, { ok: true })
    })

    // GET -> { running }
    // per-session overrides of the message settings (tools mode, model, maxSteps...), posted by
    // UIs with POST /api/sessions/:id/events {kind: "agent-loop.settings", payload}
    k.events.acceptUser('agent-loop.settings', {
      /** Allow only known keys with sane values. */
      validate(p) {
        const keys = [
          'provider',
          'model',
          'effort',
          'temperature',
          'tools',
          'maxSteps',
          'systemPrompt',
        ]
        for (const key of Object.keys(p)) {
          if (!keys.includes(key)) {
            throw new Error(`unknown setting ${key}`)
          }
        }
        if (p.tools !== undefined && !['off', 'ask', 'auto'].includes(p.tools)) {
          throw new Error('tools must be off, ask or auto')
        }
        if (p.maxSteps !== undefined && !(Number.isInteger(p.maxSteps) && p.maxSteps > 0)) {
          throw new Error('maxSteps must be a positive integer')
        }
      },
    })

    // GET ?seq=N -> dry replay: the request logged at seq, rebuilt from the log alone
    k.http.route('GET', '/sessions/:id/replay', (req, res, { params, query }) => {
      const events = k.log.readAll(ensure(params.id).id)
      const seq = Number(query.get('seq'))
      const req0 = rebuildRequest(events, seq, { blobs: k.log.blobs })
      const sha = crypto.createHash('sha256').update(JSON.stringify(req0)).digest('hex')
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ seq, sha256: sha, request: req0 }))
    })

    // POST {seq, settings?, title?} -> live replay: fork just before the request at seq and run
    // the agent there with (optionally) different settings, e.g. another model
    k.http.route('POST', '/sessions/:id/replay', async (req, res, { params, json }) => {
      const session = ensure(params.id)
      const body = await json()
      const events = k.log.readAll(session.id)
      const at = events.find((e) => e.seq === Number(body.seq) && e.kind === 'request')
      if (!at) {
        throw Object.assign(new Error(`no request event with seq ${body.seq}`), { status: 400 })
      }
      const fork = k.log.fork(session.id, at.seq - 1, {
        title: body.title || `replay of ${at.seq}`,
      })
      agent.wake(fork.id, settingsOf({ settings: body.settings || {} }, fork.id))
      res.statusCode = 202
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ id: fork.id, from: at.seq - 1 }))
    })

    // GET ?a=&b= -> branch diff: shared prefix and the events after it on each side
    k.http.route('GET', '/diff', (req, res, { query }) => {
      const a = k.log.readAll(ensure(query.get('a')).id)
      const b = k.log.readAll(ensure(query.get('b')).id)
      let common = 0
      while (
        common < a.length &&
        common < b.length &&
        a[common].seq === b[common].seq &&
        a[common].kind === b[common].kind &&
        JSON.stringify(a[common].payload) === JSON.stringify(b[common].payload)
      ) {
        common += 1
      }
      /** Short form of an event for the diff. */
      const brief = (e) => ({ seq: e.seq, kind: e.kind, actor: e.actor, summary: briefOf(e) })
      res.setHeader('content-type', 'application/json')
      res.end(
        JSON.stringify({
          common: common ? a[common - 1].seq : 0,
          a: a.slice(common).map(brief),
          b: b.slice(common).map(brief),
        }),
      )
    })

    k.http.route('GET', '/sessions/:id/status', (req, res, { params }) => {
      ensure(params.id)
      sendJson(res, 200, { running: agent.running(params.id) })
    })

    k.lifecycle.on('session.deleted', (id) => {
      queues.delete(id)
      agent.stop(id)
    })
  },
}
