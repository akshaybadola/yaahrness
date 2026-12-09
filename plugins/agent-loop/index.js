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
import { render, rebuildRequest, maskUptoOf, MASK_MIN_CHARS } from './render.js'
import crypto from 'node:crypto'
const SHA_RE = /^[a-f0-9]{64}$/
/** Rough token count of anything JSON-able (characters / 3.5; code and logs run below 4). */
export const estTokens = (x) =>
  Math.ceil((typeof x === 'string' ? x : JSON.stringify(x ?? '')).length / 3.5)
/** The agent loop's own tools (offered depending on config, never switched off per session). */
const OWN_TOOLS = ['read_result', 'load_tools']
import { fail, sendJson } from '../../kernel/util.ts'
import { describeError } from '../../kernel/errors.ts'

/** Maximum model/tool round trips per run (a safety net against endless loops). */
/** Default limit of tool steps per run (config `maxSteps`). */
const MAX_STEPS = 50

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
    // plugins on in a new session (ids; null = every plugin); applies live (plugin.json)
    let sessionPlugins = Array.isArray(k.config?.sessionPlugins) ? k.config.sessionPlugins : null
    k.settings.onChange((config) => {
      sessionPlugins = Array.isArray(config.sessionPlugins) ? config.sessionPlugins : null
    })
    k.settings.effective(() => ({
      maxSteps: MAX_STEPS,
      defaultProvider: 'azure',
      defaultTools: 'off',
      ...k.config,
      sessionPlugins: sessionPlugins ?? null,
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
     * Plugins switched off for one session: the newest `agent-loop.plugins` event (latest wins).
     * Their context blocks and tools are left out of the model's context; a call to one of their
     * tools is refused by the dispatcher (still logged).
     *
     * @param {string} session
     * @returns {Set<string>} plugin ids
     */
    function disabledPlugins(session) {
      const e = k.log.latest(session, 'agent-loop.plugins')
      if (e) {
        return new Set(e.payload.disabled || [])
      }
      // a session that never ran starts with the configured defaults; older ones keep every plugin
      return new Set(k.log.latest(session, 'system') ? [] : defaultDisabled())
    }

    /**
     * Plugins that add to the model's context (tools or system prompt blocks), except this one.
     *
     * @returns {string[]}
     */
    function switchable() {
      const ids = new Set(k.tools.list().map((t) => t.owner))
      for (const id of contextOwners) {
        ids.add(id)
      }
      ids.delete(k.id)
      return [...ids].sort()
    }
    let contextOwners = new Set() // refreshed by refreshOwners(); context.list() is async
    /** Refresh the plugins that contribute system-prompt blocks. */
    async function refreshOwners() {
      contextOwners = new Set((await k.context.list()).map((c) => c.plugin))
    }

    /**
     * Plugins off in a new session: every switchable plugin not in `sessionPlugins`.
     *
     * @returns {string[]}
     */
    function defaultDisabled() {
      if (!sessionPlugins) {
        return []
      }
      const on = new Set(sessionPlugins)
      return switchable().filter((id) => !on.has(id))
    }

    /**
     * Tools the model may use in this session (tools of session-disabled plugins left out).
     *
     * @param {string} session
     * @returns {object[]} specs from `k.tools.list()`
     */
    function activeTools(session) {
      const off = disabledPlugins(session)
      return k.tools.list().filter((tool) => !off.has(tool.owner) && tool.owner !== k.id)
    }

    /** Config of the context-size features, with defaults. */
    const hideConf = () => ({
      enabled: true,
      triggerChars: 120_000,
      keepChars: 40_000,
      ...(k.config?.hideToolResults || {}),
    })
    const dynConf = () => ({
      enabled: false,
      unit: 'group',
      core: [],
      groups: {},
      ...(k.config?.dynamicTools || {}),
    })

    /**
     * Tools loaded in a session (dynamic tool definitions): the newest `agent-loop.tools` event.
     *
     * @param {string} session
     * @returns {{groups: string[], tools: string[]}}
     */
    function loadedOf(session) {
      const p = k.log.latest(session, 'agent-loop.tools')?.payload
      return { groups: p?.groups || [], tools: p?.tools || [] }
    }

    /**
     * Whether a tool's full definition is offered: always without dynamic loading; with it, core
     * tools/groups and loaded ones.
     *
     * @param {object} tool  spec from k.tools.list()
     * @param {{groups: string[], tools: string[]}} loaded
     * @returns {boolean}
     */
    function offered(tool, loaded) {
      const dyn = dynConf()
      if (!dyn.enabled) {
        return true
      }
      const core = new Set(dyn.core || [])
      return (
        core.has(tool.name) ||
        core.has(tool.owner) ||
        loaded.tools.includes(tool.name) ||
        loaded.groups.includes(tool.owner)
      )
    }

    /**
     * Load tools into a session (dynamic tool definitions). With unit "group" a tool loads its
     * whole group. Appends an `agent-loop.tools` event only when something new was loaded.
     *
     * @param {string} session
     * @param {{groups?: string[], tools?: string[]}} want
     * @returns {{added: string[], unknown: string[]}}  added: group ids / tool names newly loaded
     */
    function loadTools(session, want) {
      const active = activeTools(session)
      const groups = new Set(active.map((t) => t.owner))
      const byName = new Map(active.map((t) => [t.name, t]))
      const cur = loadedOf(session)
      const next = { groups: new Set(cur.groups), tools: new Set(cur.tools) }
      const added = []
      const unknown = []
      const unit = dynConf().unit
      for (const g of want.groups || []) {
        if (!groups.has(g)) {
          unknown.push(g)
        } else if (!next.groups.has(g)) {
          next.groups.add(g)
          added.push(g)
        }
      }
      for (const n of want.tools || []) {
        const t = byName.get(n)
        if (!t) {
          unknown.push(n)
        } else if (unit === 'group' && !next.groups.has(t.owner)) {
          next.groups.add(t.owner)
          added.push(t.owner)
        } else if (unit !== 'group' && !next.groups.has(t.owner) && !next.tools.has(n)) {
          next.tools.add(n)
          added.push(n)
        }
      }
      if (added.length) {
        k.log.append(
          session,
          'agent-loop.tools',
          { groups: [...next.groups].sort(), tools: [...next.tools].sort() },
          { actor: 'agent' },
        )
      }
      return { added, unknown }
    }

    /**
     * The tool index added to the system prompt with dynamic loading: every group and tool with a
     * few words. It changes only when the set of tools changes (not when tools are loaded).
     *
     * @param {string} session
     * @returns {string}
     */
    function toolIndex(session) {
      const dyn = dynConf()
      const byGroup = new Map()
      for (const t of activeTools(session)) {
        byGroup.set(t.owner, [...(byGroup.get(t.owner) || []), t])
      }
      const short = (d) => {
        const first = String(d || '')
          .split(/(?<=[.!?])\s|\n/)[0]
          .trim()
        return first.length > 90 ? first.slice(0, 87) + '...' : first
      }
      const lines = [
        '## Tools',
        'Only some tools have full definitions in this request. All tools are listed below by ' +
          'group. To use one that you cannot call yet, call load_tools with its group (or the ' +
          'tool names); it can be called from your next step. Load only what the task needs.',
      ]
      for (const [g, tools] of [...byGroup].sort(([a], [b]) => a.localeCompare(b))) {
        const about = dyn.groups?.[g]
        lines.push('', `### ${g} (${tools.length} tools)${about ? ': ' + about : ''}`)
        for (const t of tools.sort((a, b) => a.name.localeCompare(b.name))) {
          const d = short(t.description)
          lines.push(`- ${t.name}${d ? ': ' + d : ''}`)
        }
      }
      return lines.join('\n')
    }

    /**
     * Make sure the log holds the current system prompt (user prompt + plugin context blocks of
     * the plugins on for this session). A new `system` event is appended only when the text changed.
     *
     * @param {string} session
     * @param {object} settings
     * @returns {Promise<boolean>} whether tools are enabled for this run
     */
    async function ensureSystem(session, settings) {
      await refreshOwners()
      if (
        sessionPlugins &&
        !k.log.latest(session, 'agent-loop.plugins') &&
        !k.log.latest(session, 'system')
      ) {
        // pin the defaults on the first run, so later config changes leave this session alone
        k.log.append(
          session,
          'agent-loop.plugins',
          { disabled: defaultDisabled() },
          { actor: 'system' },
        )
      }
      const off = disabledPlugins(session)
      const toolsOn = settings.tools !== 'off' && activeTools(session).length > 0
      const all = await k.context.collect(session, { tools: toolsOn })
      const context = all.filter((c) => !off.has(c.plugin))
      const index = toolsOn && dynConf().enabled ? toolIndex(session) : ''
      const text = [
        String(settings.systemPrompt || '').trim(),
        ...context.map((c) => c.text),
        index,
      ]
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
     * @param {string} session
     * @returns {object[]}
     */
    function toolDefinitions(session) {
      const loaded = loadedOf(session)
      const own = k.tools
        .list()
        .filter((t) => t.owner === k.id)
        .filter(
          (t) =>
            // always: long results are truncated (kernel) and their stubs/notes point to it
            t.name === 'read_result' || (t.name === 'load_tools' && dynConf().enabled),
        )
      return [...own, ...activeTools(session).filter((t) => offered(t, loaded))].map((tool) => ({
        type: 'function',
        function: { name: tool.name, description: tool.description, parameters: tool.parameters },
      }))
    }

    /**
     * Make sure the log holds the tool definitions offered to the model. A `tools` event is
     * appended only when they changed (a plugin was enabled, upgraded, removed, or switched on or
     * off for this session).
     *
     * @param {string} session
     * @returns {object[]} the definitions
     */
    function ensureTools(session) {
      const tools = toolDefinitions(session)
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
          // rate limits / transient errors: the UI shows "retrying in N s" (ephemeral, not logged)
          onRetry: (info) => k.events.emit(session, 'retry', { stream: reply.streamId, ...info }),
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
      const off = disabledPlugins(session)
      const owners = new Map(k.tools.list().map((t) => [t.name, t.owner]))
      if (dynConf().enabled) {
        // a call to a known tool that was not loaded yet (some models guess from the index): load it
        const loaded = loadedOf(session)
        const missing = activeTools(session)
          .filter((t) => !offered(t, loaded) && parsed.some((c) => c.name === t.name))
          .map((t) => t.name)
        if (missing.length) {
          loadTools(session, { tools: missing })
        }
      }
      for (const call of parsed) {
        if (!signal.aborted) {
          const owner = owners.get(call.name)
          const refused = off.has(owner)
            ? {
                ...call,
                unavailable: `Tool "${call.name}" is not available: plugin "${owner}" is switched off for this session.`,
              }
            : call
          await k.tools.dispatch(session, refused, { actor: 'agent', signal })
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
     * Rolling summary: when the rendered context exceeds `summarize.triggerMessages` messages or
     * `summarize.triggerTokens` (estimated), ask the model to summarize the older part and log it
     * as a `summary` event (render.js then uses it in place of those events).
     *
     * The cut goes on a safe boundary: a `user`/`inject` event, or the start of a tool round (an
     * assistant reply after the previous round's results), never between a call and its result.
     * It keeps the most that fits in `keepMessages` and `keepTokens`; when even the last round is
     * bigger, it keeps just that, so a long tool loop can still be compacted. Automatic summaries
     * are off unless `summarize.enabled`; a manual compact (force) always tries.
     *
     * @param {string} session
     * @param {object} settings
     * @param {AbortSignal} signal
     * @param {{force?: boolean, keep?: number}} [opts]  force: summarize now (manual compact),
     *   ignoring `enabled` and the triggers; keep: messages to keep verbatim
     * @returns {Promise<{upto: number, kept: number, before: number, after: number}|{skipped: string}>}
     *   before/after: estimated tokens of the rendered context
     */
    async function maybeSummarize(session, settings, signal, { force = false, keep } = {}) {
      const conf = {
        triggerMessages: 60,
        keepMessages: 20,
        triggerTokens: 100_000,
        keepTokens: 30_000,
        ...(k.config?.summarize || {}),
      }
      if (keep) {
        conf.keepMessages = keep
      }
      if (!conf.enabled && !force) {
        return { skipped: 'disabled' }
      }
      const events = k.log.readAll(session)
      const msgs = render(events, { blobs: k.log.blobs })
      const before = estTokens(msgs)
      if (!force && msgs.length <= conf.triggerMessages && before <= conf.triggerTokens) {
        return { skipped: 'below trigger' }
      }
      const prev = events.findLast((e) => e.kind === 'summary')
      const live = events.filter((e) => !prev || e.seq > prev.payload.upto)
      const cut = cutPoint(live, conf, maskUptoOf(events))
      if (cut <= 0) {
        return { skipped: 'nothing old enough to summarize' }
      }
      const upto = live[cut - 1].seq
      // flat: tool rounds as text, so the request needs no tool definitions
      const older = render(
        events.filter((e) => e.seq <= upto),
        { blobs: k.log.blobs, maskUpto: maskUptoOf(events), flat: true },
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
      for await (const delta of llm.stream({
        ...paramsOf(settings),
        messages: ask,
        signal,
        onRetry: (info) => k.events.emit(session, 'retry', info),
      })) {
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
          {
            upto,
            text: text.trim(),
            model: settings.model || null,
            ...(force ? { manual: true } : {}),
          },
          { actor: 'agent' },
        )
        evictUnused(session, live)
        const after = estTokens(render(k.log.readAll(session), { blobs: k.log.blobs }))
        return { upto, kept: live.length - cut, before, after }
      }
      return { skipped: 'empty summary' }
    }

    /**
     * Where to cut a log for a summary: the index in `live` of the first event kept verbatim.
     * Candidates are safe boundaries (see maybeSummarize); the earliest one whose kept part fits
     * the limits wins, else the last one.
     *
     * @param {object[]} live  events after the previous summary
     * @param {{keepMessages: number, keepTokens: number}} conf
     * @param {number} maskUpto  hide mark (hidden results count as their stub)
     * @returns {number}  -1 when there is no boundary with something before it
     */
    function cutPoint(live, conf, maskUpto) {
      const open = new Set()
      const callSeq = new Map()
      const bounds = []
      const size = new Array(live.length).fill(0) // estimated tokens per event
      const count = new Array(live.length).fill(0) // rendered messages per event
      live.forEach((e, i) => {
        const p = e.payload || {}
        if (['user', 'inject', 'assistant'].includes(e.kind) && i > 0 && open.size === 0) {
          bounds.push(i)
        }
        if (e.kind === 'assistant') {
          for (const c of p.tool_calls || []) {
            open.add(c.id)
            callSeq.set(c.id, e.seq)
          }
          size[i] = estTokens({ t: p.text, c: p.tool_calls })
          count[i] = 1
        } else if (e.kind === 'tool_result') {
          open.delete(p.call_id)
          const len = String(p.content ?? '').length
          const hidden = (callSeq.get(p.call_id) ?? Infinity) <= maskUpto && len > MASK_MIN_CHARS
          size[i] = hidden ? 40 : estTokens(p.content)
          count[i] = 1
        } else if (e.kind === 'user' || e.kind === 'inject') {
          size[i] = estTokens(p.text ?? p.data)
          count[i] = 1
        }
      })
      if (!bounds.length) {
        return -1
      }
      const sufSize = new Array(live.length + 1).fill(0)
      const sufCount = new Array(live.length + 1).fill(0)
      for (let i = live.length - 1; i >= 0; i -= 1) {
        sufSize[i] = sufSize[i + 1] + size[i]
        sufCount[i] = sufCount[i + 1] + count[i]
      }
      const fits = bounds.find(
        (i) => sufSize[i] <= conf.keepTokens && sufCount[i] <= conf.keepMessages,
      )
      return fits ?? bounds.at(-1)
    }

    /**
     * Dynamic tool definitions: after a compaction (the prompt cache is rebuilt anyway), drop the
     * loaded groups/tools not used since the previous compaction.
     *
     * @param {string} session
     * @param {object[]} live  events since the previous summary
     */
    function evictUnused(session, live) {
      if (!dynConf().enabled) {
        return
      }
      const used = new Set()
      for (const e of live) {
        if (e.kind === 'assistant') {
          for (const c of e.payload.tool_calls || []) {
            used.add(c.name)
          }
        }
      }
      const owners = new Map(k.tools.list().map((t) => [t.name, t.owner]))
      const usedGroups = new Set([...used].map((n) => owners.get(n)).filter(Boolean))
      const cur = loadedOf(session)
      const next = {
        groups: cur.groups.filter((g) => usedGroups.has(g)),
        tools: cur.tools.filter((n) => used.has(n)),
      }
      if (next.groups.length !== cur.groups.length || next.tools.length !== cur.tools.length) {
        k.log.append(session, 'agent-loop.tools', { ...next, evicted: true }, { actor: 'system' })
      }
    }

    /**
     * Hidden tool results: when the visible tool output (results after the hide mark, longer than
     * the stub) exceeds `hideToolResults.triggerChars`, move the mark forward so only the newest
     * results totalling at most `keepChars` stay visible (the newest one always does). Moving in
     * batches keeps the rendered prefix stable between moves, for the prompt cache.
     *
     * @param {string} session
     * @returns {number|null}  the new mark, or null when unchanged
     */
    function maybeHide(session) {
      const conf = hideConf()
      if (!conf.enabled) {
        return null
      }
      const events = k.log.readAll(session)
      const prevSummary = events.findLast((e) => e.kind === 'summary')
      const from = Math.max(maskUptoOf(events), prevSummary?.payload.upto ?? -1)
      const callSeq = new Map()
      const visible = [] // [{seq of the call, chars}]
      for (const e of events) {
        if (e.kind === 'assistant') {
          for (const c of e.payload.tool_calls || []) {
            callSeq.set(c.id, e.seq)
          }
        } else if (e.kind === 'tool_result') {
          const seq = callSeq.get(e.payload.call_id)
          const len = String(e.payload.content ?? '').length
          if (seq != null && seq > from && len > MASK_MIN_CHARS) {
            visible.push({ seq, len })
          }
        }
      }
      const total = visible.reduce((a, v) => a + v.len, 0)
      if (total <= conf.triggerChars || visible.length < 2) {
        return null
      }
      // keep the newest results within keepChars (at least the newest call's results)
      let kept = 0
      let upto = null
      const newest = visible.at(-1).seq
      for (let i = visible.length - 1; i >= 0; i -= 1) {
        const v = visible[i]
        if (v.seq !== newest && kept + v.len > conf.keepChars) {
          upto = v.seq
          break
        }
        kept += v.len
      }
      if (upto == null) {
        return null
      }
      k.log.append(session, 'agent-loop.mask', { upto }, { actor: 'system' })
      return upto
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
        const maxSteps = settings.maxSteps || Number(k.config?.maxSteps) || MAX_STEPS
        for (let step = 0; step < maxSteps; step += 1) {
          await maybeSummarize(session, settings, signal)
          maybeHide(session)
          // per step: load_tools (dynamic definitions) or a compaction may have changed the set
          const tools = toolsOn ? ensureTools(session) : undefined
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
          // messages typed while the agent worked join here, so the next step already sees them
          takeQueued(session, { steer: true })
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
    // session -> [{id, payload, settings}]: user messages sent while a run was active. In memory
    // only: a kernel restart drops them (the UI still shows the text it sent).
    const userQueues = new Map()

    /** Tell UIs what is waiting (ephemeral: the queue is not part of the log). */
    const queueChanged = (session) =>
      k.events.emit(session, 'queue', {
        items: (userQueues.get(session) || []).map((q) => ({
          id: q.id,
          text: q.payload.text,
          images: q.payload.images?.length || 0,
        })),
      })

    /**
     * Append a user message (and the first-message title) to the log.
     *
     * @param {string} session
     * @param {object} payload  {text, images?, settings, steer?}
     * @returns {object} the appended event
     */
    function appendUser(session, payload) {
      const s = k.log.open(session)
      const hadUser = !!k.log.latest(session, 'user')
      const event = k.log.append(session, 'user', payload, { actor: 'user' })
      const title = s?.title ?? 'New chat'
      if (!hadUser && title === 'New chat') {
        k.log.append(
          session,
          'meta',
          { title: (payload.text || 'Image').slice(0, 40) },
          { actor: 'user' },
        )
      }
      return event
    }

    /**
     * Log every queued user message of a session, oldest first.
     *
     * @param {string} session
     * @param {{steer?: boolean}} [opts]  steer: joined a running tool loop (render keeps its
     *   reasoning blocks, since the provider sees one continuing turn)
     * @returns {object|undefined} settings of the newest queued message
     */
    function takeQueued(session, { steer = false } = {}) {
      const queue = userQueues.get(session)
      if (!queue?.length) {
        return undefined
      }
      userQueues.delete(session)
      for (const q of queue) {
        appendUser(session, {
          ...q.payload,
          settings: q.settings,
          ...(steer ? { steer: true } : {}),
        })
      }
      queueChanged(session)
      return queue.at(-1).settings
    }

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
      if (runs.has(session)) {
        return
      }
      if (userQueues.get(session)?.length) {
        const settings = takeQueued(session)
        start(session, settings)
        return
      }
      const queue = queues.get(session)
      if (!queue?.length) {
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

      /**
       * The settings a run in this session would use, with `patch` applied on top (the same layers
       * as a message: plugin defaults < latest message < `agent-loop.settings` < patch). The
       * scheduler uses it to run a job with `{tools: 'ask'}` or `{tools: 'off'}`.
       *
       * @param {string} session
       * @param {object} [patch]  e.g. {tools: 'off'}
       * @returns {object} full run settings (pass to wake or inject)
       */
      settings: (session, patch = {}) => settingsOf({ settings: patch }, session),

      /** Number of queued events (injects and user messages) for a session. */
      queued: (session) =>
        (queues.get(session)?.length || 0) + (userQueues.get(session)?.length || 0),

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
    k.tools.register({
      name: 'read_result',
      tier: 'READ',
      description:
        'Show a tool result that is hidden in your context (shown there as "[hidden: result of ' +
        '...]"). offset/length page through long results.',
      parameters: {
        type: 'object',
        properties: {
          call_id: { type: 'string', description: 'call_id from the hidden-result stub' },
          offset: { type: 'integer', minimum: 0, description: 'start character (default 0)' },
          length: { type: 'integer', minimum: 1, maximum: 16000, description: 'default 12000' },
        },
        required: ['call_id'],
      },
      /** Return (a page of) the full result, from the log or its stored blob. */
      run: async ({ call_id: id, offset = 0, length = 12000 }, ctx) => {
        const r = k.log
          .readAll(ctx.session)
          .findLast((e) => e.kind === 'tool_result' && e.payload.call_id === id)?.payload
        if (!r) {
          return { isError: true, content: `No tool result with call_id "${id}" in this session.` }
        }
        let full = String(r.content ?? '')
        if (r.full_ref) {
          try {
            full = k.log.blobs.getText(r.full_ref)
          } catch {
            // blob gone: the inline (truncated) copy is all there is
          }
        }
        const page = full.slice(offset, offset + length)
        const rest = full.length - offset - page.length
        return (
          page +
          (rest > 0
            ? `\n…[${rest} more characters; read_result with offset ${offset + page.length}]`
            : '')
        )
      },
    })

    k.tools.register({
      name: 'load_tools',
      tier: 'READ',
      description:
        'Load tools listed in the tool index of the system prompt so you can call them from your ' +
        'next step. Give whole groups or tool names.',
      parameters: {
        type: 'object',
        properties: {
          groups: { type: 'array', items: { type: 'string' }, description: 'group ids' },
          tools: { type: 'array', items: { type: 'string' }, description: 'tool names' },
        },
      },
      /** Add groups/tools to the session's loaded set. */
      run: async ({ groups = [], tools = [] }, ctx) => {
        if (!dynConf().enabled) {
          return 'All tools are already available.'
        }
        if (!groups.length && !tools.length) {
          return { isError: true, content: 'Give groups or tools to load.' }
        }
        const { added, unknown } = loadTools(ctx.session, { groups, tools })
        const known = [...new Set(activeTools(ctx.session).map((t) => t.owner))].sort()
        const parts = []
        if (added.length) {
          parts.push(`Loaded ${added.join(', ')}; callable from your next step.`)
        } else if (!unknown.length) {
          parts.push('Already loaded.')
        }
        if (unknown.length) {
          parts.push(`Unknown: ${unknown.join(', ')} (groups: ${known.join(', ')}).`)
        }
        return unknown.length && !added.length
          ? { isError: true, content: parts.join(' ') }
          : parts.join(' ')
      },
    })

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
      // layers: server defaults (plugin config) < latest message settings < per-session override
      // (an `agent-loop.settings` event) < this request
      const { maxSteps: _stale, ...last } = k.log.latest(session, 'user')?.payload.settings || {}
      const override = k.log.latest(session, 'agent-loop.settings')?.payload || {}
      const d = k.config || {}
      const s = { ...last, ...override, ...(body.settings || {}) }
      const cap = Number(d.maxStepsCap) || 50
      const steps = Number(s.maxSteps) || Number(d.maxSteps) || MAX_STEPS
      const provider = s.provider || d.defaultProvider
      const tools = s.tools ?? d.defaultTools
      return {
        // any provider id; the llm service is the authority and rejects unknown ones by name
        provider: /^[a-z][\w-]*$/i.test(provider || '') ? provider : 'azure',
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
      // images: data URLs (new uploads) or {blob, mime} refs of stored blobs (edit / resend)
      const images = (body.images || []).slice(0, 8).map((x) => {
        if (typeof x === 'string') {
          return k.log.blobs.putDataUrl(x)
        }
        if (!SHA_RE.test(x?.blob || '') || !/^image\//.test(x?.mime || '')) {
          throw Object.assign(new Error('bad image reference'), { status: 400 })
        }
        k.log.blobs.get(x.blob) // throws if unknown
        return { blob: x.blob, mime: x.mime }
      })
      if (!text && !images.length) {
        return fail(res, 400, 'Empty message')
      }
      const settings = settingsOf(body, session.id)
      // meta: provenance from UI plugins (e.g. {cite, page, rect} of a PDF selection); not rendered
      const meta = Array.isArray(body.meta) ? body.meta.slice(0, 20) : []
      if (JSON.stringify(meta).length > 16384) {
        return fail(res, 400, 'meta too large')
      }
      const payload = {
        text,
        ...(images.length ? { images } : {}),
        ...(meta.length ? { meta } : {}),
      }
      if (agent.running(session.id)) {
        if (!body.queue && !body.interrupt) {
          return fail(res, 409, 'The agent is already running in this session.')
        }
        const queue = userQueues.get(session.id) || []
        const id = crypto.randomBytes(6).toString('hex')
        queue.push({ id, payload, settings })
        userQueues.set(session.id, queue)
        queueChanged(session.id)
        if (body.interrupt) {
          // send now: stop the current step; when the run ends the queue (earlier messages first,
          // then this one) is logged and a new run starts on it
          agent.stop(session.id)
        }
        return sendJson(res, 202, {
          queued: true,
          id,
          position: queue.length,
          interrupted: !!body.interrupt,
        })
      }
      const event = appendUser(session.id, { ...payload, settings })
      agent.wake(session.id, settings)
      sendJson(res, 202, { seq: event.seq })
    })

    // (message) body.interrupt: during a run, queue it and stop the current step, so it is read right away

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

    // POST {settings?, keep?} -> summarize the older part of the context now (manual compact)
    k.http.route('POST', '/sessions/:id/compact', async (req, res, { params, json }) => {
      const session = ensure(params.id)
      if (agent.running(session.id)) {
        return fail(res, 409, 'The agent is running; compact when it is idle.')
      }
      const body = await json()
      const keep = Number.isInteger(body.keep) && body.keep > 0 ? body.keep : undefined
      const r = await maybeSummarize(
        session.id,
        settingsOf(body, session.id),
        AbortSignal.timeout(Number(k.config?.timeoutMs) || 300000),
        { force: true, keep },
      )
      sendJson(res, 200, r)
    })

    // GET -> rough size of what the model would see now, by part:
    // {system, tools, summary, history, messages, hidden, loaded} (estimated tokens, chars / 3.5;
    // the stats line shows the provider's real total as of the last reply)
    k.http.route('GET', '/sessions/:id/context', (req, res, { params }) => {
      const session = ensure(params.id)
      const events = k.log.readAll(session.id)
      const msgs = render(events, { blobs: k.log.blobs })
      const tools = events.findLast((e) => e.kind === 'tools')?.payload
      const summary = events.findLast((e) => e.kind === 'summary')
      let system = 0
      let history = 0
      let hidden = 0
      for (const m of msgs) {
        if (m.role === 'system') {
          system += estTokens(m.content)
        } else {
          history += estTokens(m)
          if (m.role === 'tool' && /^\[hidden: result of /.test(m.content)) {
            hidden += 1
          }
        }
      }
      sendJson(res, 200, {
        system,
        tools: tools ? estTokens(tools.tools) : 0,
        toolCount: tools?.tools?.length ?? 0,
        summary: summary ? estTokens(summary.payload.text) : 0,
        history,
        total: system + history + (tools ? estTokens(tools.tools) : 0),
        messages: msgs.length,
        summarizedUpto: summary?.payload.upto ?? null,
        hidden,
        hiddenUpto: maskUptoOf(events) >= 0 ? maskUptoOf(events) : null,
        ...(dynConf().enabled ? { loaded: loadedOf(session.id) } : {}),
      })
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

    // per-session plugin switches: {disabled: [plugin ids]} (latest wins), posted by UIs with
    // POST /api/sessions/:id/events {kind: "agent-loop.plugins", payload}
    k.events.acceptUser('agent-loop.plugins', {
      /** Allow only {disabled: string[]}. */
      validate(p) {
        for (const key of Object.keys(p)) {
          if (key !== 'disabled') {
            throw new Error(`unknown key ${key}`)
          }
        }
        if (!Array.isArray(p.disabled) || !p.disabled.every((x) => typeof x === 'string')) {
          throw new Error('disabled must be a list of plugin ids')
        }
        if (p.disabled.includes(k.id)) {
          throw new Error(`${k.id} cannot be switched off`)
        }
      },
    })

    // GET -> plugins that add to the model's context (tools or system prompt blocks), and whether
    // each is on for this session: {plugins: [{id, enabled, tools: [names], context: [ids]}]}
    // GET -> the plugins a session can switch and the defaults for new sessions:
    // {plugins: [{id, tools: [names], context: [ids]}], sessionPlugins: [ids] | null (= all)}
    k.http.route('GET', '/plugins', async (req, res) => {
      const byId = new Map()
      /** Entry for one plugin id. */
      const entry = (id) => {
        if (!byId.has(id)) {
          byId.set(id, { id, tools: [], context: [] })
        }
        return byId.get(id)
      }
      for (const tool of k.tools.list()) {
        entry(tool.owner).tools.push(tool.name)
      }
      for (const c of await k.context.list()) {
        entry(c.plugin).context.push(c.id)
      }
      byId.delete(k.id)
      const plugins = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id))
      sendJson(res, 200, { plugins, sessionPlugins })
    })

    k.http.route('GET', '/sessions/:id/plugins', async (req, res, { params }) => {
      const session = ensure(params.id)
      await refreshOwners()
      const off = disabledPlugins(session.id)
      const byId = new Map()
      /** Entry for one plugin id. */
      const entry = (id) => {
        if (!byId.has(id)) {
          byId.set(id, { id, enabled: !off.has(id), tools: [], context: [] })
        }
        return byId.get(id)
      }
      for (const tool of k.tools.list()) {
        entry(tool.owner).tools.push(tool.name)
      }
      for (const c of await k.context.list()) {
        entry(c.plugin).context.push(c.id)
      }
      const plugins = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id))
      sendJson(res, 200, { plugins, disabled: [...off] })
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
      const items = (userQueues.get(params.id) || []).map((q) => ({
        id: q.id,
        text: q.payload.text,
        images: q.payload.images?.length || 0,
      }))
      sendJson(res, 200, { running: agent.running(params.id), queued: items })
    })

    // DELETE -> take a queued (not yet logged) user message back; 404 once it joined the log
    k.http.route('DELETE', '/sessions/:id/queue/:qid', (req, res, { params }) => {
      ensure(params.id)
      const queue = userQueues.get(params.id) || []
      const i = queue.findIndex((q) => q.id === params.qid)
      if (i < 0) {
        return fail(res, 404, 'Not queued (already sent to the agent?)')
      }
      const [item] = queue.splice(i, 1)
      if (!queue.length) {
        userQueues.delete(params.id)
      }
      queueChanged(params.id)
      sendJson(res, 200, { ok: true, text: item.payload.text })
    })

    /** Drop a session's queues and stop its run (deleted or archived). */
    const forget = (id) => {
      queues.delete(id)
      userQueues.delete(id)
      agent.stop(id)
    }
    k.lifecycle.on('session.deleted', forget)
    k.lifecycle.on('session.archived', forget)
  },
}
