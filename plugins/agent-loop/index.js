import { render } from './render.js'
import { fail, sendJson } from '../../kernel/util.js'

const MAX_STEPS = 12
const newStream = () => Math.random().toString(36).slice(2, 10)

export default {
  setup(k) {
    const llm = k.services.get('llm')
    const runs = new Map() // session -> AbortController
    const status = (session, state, extra) => k.events.emit(session, 'run', { state, ...extra })

    function ensureSystem(session, settings) {
      const toolsOn = settings.tools !== 'off' && k.tools.list().length > 0
      const ctx = k.context.collect(session, { tools: toolsOn })
      const text = [String(settings.systemPrompt || '').trim(), ...ctx.map((c) => c.text)].filter(Boolean).join('\n\n')
      const cur = k.log.latest(session, 'system')
      if ((cur?.payload.text || '') !== text) k.log.append(session, 'system', { text, sources: ctx.map((c) => c.id) }, { actor: 'system' })
      return toolsOn
    }

    async function run(session, settings, ac) {
      const { signal } = ac
      status(session, 'started')
      try {
        const toolsOn = ensureSystem(session, settings)
        const toolDefs = toolsOn ? k.tools.list().map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })) : undefined
        for (let step = 0; step < MAX_STEPS; step++) {
          const messages = render(k.log.readAll(session), { blobs: k.log.blobs })
          const streamId = newStream()
          let text = '', reasoning = '', calls = [], blocks = [], usage, failure = null
          try {
            for await (const d of llm.stream({ provider: settings.provider, model: settings.model, effort: settings.effort, temperature: settings.temperature, messages, tools: toolDefs, signal })) {
              if (d.toolCalls) { calls = d.toolCalls; blocks = d.thinkingBlocks || []; usage = d.usage; continue }
              text += d.content; reasoning += d.reasoning || ''
              k.events.emit(session, 'delta', { stream: streamId, text: d.content, reasoning: d.reasoning || '' })
            }
          } catch (e) { if (!signal.aborted) failure = e.message }

          const parsed = calls.map((c) => {
            try { return { id: c.id, name: c.name, args: JSON.parse(c.arguments || '{}') } }
            catch (e) { return { id: c.id, name: c.name, args: null, argsRaw: c.arguments, argsError: `arguments are not valid JSON (${e.message}) — the reply may have been cut off` } }
          })
          if (text || reasoning || parsed.length || failure) {
            k.log.append(session, 'assistant', {
              stream: streamId, text, ...(reasoning ? { reasoning } : {}),
              ...(parsed.length ? { tool_calls: parsed.map((c) => ({ id: c.id, name: c.name, args: c.args ?? c.argsRaw })) } : {}),
              ...(blocks.length ? { thinking_blocks: blocks } : {}),
              model: settings.model || null, ...(usage ? { usage } : {}),
              ...(failure ? { error: failure } : {}), ...(signal.aborted ? { aborted: true } : {}),
            }, { actor: 'agent' })
          }
          if (failure) { k.log.append(session, 'error', { message: failure, where: 'llm' }, { actor: 'system' }); break }
          if (signal.aborted || !parsed.length) break

          for (const c of parsed) {
            if (signal.aborted) { // keep the log consistent: every call gets a result
              k.log.append(session, 'tool_call', { call_id: c.id, name: c.name, args: c.args ?? c.argsRaw }, { actor: 'agent' })
              k.log.append(session, 'tool_result', { call_id: c.id, ok: false, aborted: true, content: 'Cancelled by the user.' }, { actor: 'system' })
              continue
            }
            await k.tools.dispatch(session, c, { actor: 'agent', signal })
          }
          if (signal.aborted) break
          if (step === MAX_STEPS - 1) k.log.append(session, 'error', { message: `Stopped after ${MAX_STEPS} tool steps.`, where: 'agent' }, { actor: 'system' })
        }
      } catch (e) {
        k.log.append(session, 'error', { message: e.message, where: 'agent' }, { actor: 'system' })
      } finally {
        runs.delete(session)
        status(session, 'finished')
      }
    }

    // service "agent": wake(session, settings) starts a run; one run per session at a time.
    const agent = {
      running: (session) => runs.has(session),
      wake(session, settings) {
        if (runs.has(session)) throw Object.assign(new Error('The agent is already running in this session.'), { status: 409 })
        const ac = new AbortController()
        runs.set(session, ac)
        const done = run(session, settings, ac)
        return { done }
      },
      stop: (session) => { runs.get(session)?.abort(); return runs.has(session) },
    }
    k.services.provide('agent', agent)

    const settingsOf = (b, session) => {
      const last = k.log.latest(session, 'user')?.payload.settings || {}
      const s = { ...last, ...(b.settings || {}) }
      return { provider: s.provider === 'openai' ? 'openai' : 'azure', model: s.model || '', effort: s.effort || '', temperature: s.temperature ?? '', tools: ['ask', 'auto'].includes(s.tools) ? s.tools : 'off', systemPrompt: s.systemPrompt || '' }
    }
    const ensure = (id) => { const s = k.log.open(id); if (!s) throw Object.assign(new Error('No such session'), { status: 404 }); return s }

    // POST {text, images:[dataURL], settings} -> appends the user event, starts the run
    k.http.route('POST', '/sessions/:id/message', async (req, res, { params, json }) => {
      const s = ensure(params.id)
      const b = await json()
      const text = String(b.text || '')
      const images = (b.images || []).slice(0, 8).map((u) => k.log.blobs.putDataUrl(u))
      if (!text && !images.length) return fail(res, 400, 'Empty message')
      if (agent.running(s.id)) return fail(res, 409, 'The agent is already running in this session.')
      const settings = settingsOf(b, s.id)
      const hadUser = !!s.latest('user')
      const ev = k.log.append(s.id, 'user', { text, ...(images.length ? { images } : {}), settings }, { actor: 'user' })
      if (!hadUser && s.title === 'New chat') k.log.append(s.id, 'meta', { title: (text || 'Image').slice(0, 40) }, { actor: 'user' })
      agent.wake(s.id, settings)
      sendJson(res, 202, { seq: ev.seq })
    })
    // POST {settings?} -> run again without a new user message (used after a fork, or to resume)
    k.http.route('POST', '/sessions/:id/wake', async (req, res, { params, json }) => {
      const s = ensure(params.id)
      agent.wake(s.id, settingsOf(await json(), s.id))
      sendJson(res, 202, { ok: true })
    })
    k.http.route('POST', '/sessions/:id/stop', (req, res, { params }) => { ensure(params.id); agent.stop(params.id); sendJson(res, 200, { ok: true }) })
    k.http.route('GET', '/sessions/:id/status', (req, res, { params }) => { ensure(params.id); sendJson(res, 200, { running: agent.running(params.id) }) })
    k.lifecycle.on('session.deleted', (id) => agent.stop(id))
  },
}
