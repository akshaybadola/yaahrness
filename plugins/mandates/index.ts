/**
 * mandates plugin: the agent-facing and UI side of mandates (the enforcement is the kernel's,
 * kernel/mandates.ts).
 *
 * - `mandate_propose` (READ): validates a draft the agent wrote from the user's request and hands it
 *   back as data. It grants nothing and cannot attach to the current chat: the user opens it in a NEW
 *   chat with a button on the card, approves it there, then sends the first instruction.
 * - a context block lists the chat's active mandate (what runs without asking, what is left), read
 *   from the kernel's `mandate` / `mandate_use` events.
 * - browser modules: the draft card, the approval card and a side panel.
 *
 * Example:
 *   mandate_propose {title: 'lr sweep', hours: 12, rules: [{tool: 'trainer_train', maxCalls: 20, envelope: {…}}]}
 *   -> data.draft, shown as a card with [Start chat with this mandate]
 */
import type { PluginApi } from '../../sdk/types.ts'

interface Rule {
  tool?: string
  maxCalls?: number
  envelope?: unknown
}
const TOOL_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

/** What a chat's mandate events say is in force (null: none active). */
export function inForce(events: Array<{ kind: string; payload?: any }>, now: number) {
  let m: any = null
  const used: Record<string, number> = {}
  for (const e of events) {
    if (e.kind === 'mandate' && e.payload) {
      m = e.payload
    } else if (e.kind === 'mandate_use' && e.payload?.mandate === m?.mandate) {
      used[e.payload.rule] = (used[e.payload.rule] || 0) + (e.payload.cost || 1)
    }
  }
  if (!m || m.status !== 'active' || m.expires <= now) {
    return null
  }
  return { ...m, used }
}

export default {
  /** Plugin entry point. */
  setup(k: PluginApi) {
    k.assets('ui')
    k.contribute('ui.toolcard', { tools: ['mandate_propose'], module: 'draft.ts' })
    k.contribute('ui.renderer', { kind: 'mandate', module: 'card.ts' })
    k.contribute('ui.panel', { id: 'mandates', title: 'Mandate', order: 60, module: 'panel.ts' })

    k.tools.register({
      name: 'mandate_propose',
      tier: 'READ',
      description:
        'Draft a mandate: calls you may run without asking, inside limits the user approves. Use it ' +
        'when the user wants you to carry on with a long task (runs, retries, fetching results) ' +
        'without a card for each step. It only drafts: the user opens it in a NEW chat and approves ' +
        'it there before anything runs, so it never changes what you may do in this chat. ' +
        'Each rule names one tool, an optional maxCalls and an envelope: for a tool that checks ' +
        'envelopes itself (trainer_*) its own format, otherwise {args: {properties: {name: ' +
        '{const|enum|type|minimum|maximum|pattern}}, required: [...]}} which pins the arguments ' +
        '(an argument not listed is refused). Ask for the smallest envelope that does the job.',
      parameters: {
        type: 'object',
        required: ['title', 'rules'],
        properties: {
          title: { type: 'string' },
          hours: { type: 'number' },
          commit: { type: 'string' },
          autopilot: {
            type: 'object',
            description:
              'Let the task plugin carry on without a message from the user: {runs, maxStepsPerRun?}. ' +
              'runs is the most runs it may start by itself (you must choose it); maxStepsPerRun ' +
              'defaults to 15.',
            properties: {
              runs: { type: 'integer', minimum: 1, maximum: 100 },
              maxStepsPerRun: { type: 'integer', minimum: 1, maximum: 50 },
            },
            required: ['runs'],
          },
          tasks: {
            type: 'array',
            description:
              'The plan for the new chat (see task_plan for the shape). It is shown on the card and ' +
              'the user approves it together with the mandate.',
          },
          rules: { type: 'array' },
        },
      },
      /** Validate the draft against the registered tools and return it as data. */
      run(a: {
        title: string
        hours?: number
        commit?: string
        autopilot?: { runs?: number; maxStepsPerRun?: number }
        tasks?: unknown[]
        rules: Rule[]
      }) {
        const known = new Set((k.tools.list() as Array<{ name: string }>).map((t) => t.name))
        const bad = (a.rules || []).findIndex(
          (r) => !r?.tool || !TOOL_RE.test(r.tool) || !known.has(r.tool),
        )
        if (!a.rules?.length) {
          return { isError: true, content: 'rules must list at least one rule' }
        }
        if (bad >= 0) {
          return {
            isError: true,
            content: `rule ${bad + 1}: "${a.rules[bad]?.tool}" is not a registered tool`,
          }
        }
        const hours = Math.min(Math.max(Number(a.hours) || 6, 0.1), 14 * 24)
        const draft = {
          title: String(a.title).slice(0, 120),
          hours,
          commit: a.commit || 'approved',
          ...(a.autopilot ? { autopilot: a.autopilot } : {}),
          ...(Array.isArray(a.tasks) && a.tasks.length ? { tasks: a.tasks.slice(0, 50) } : {}),
          rules: a.rules,
        }
        if (a.autopilot && !(Number.isInteger(a.autopilot.runs) && a.autopilot.runs! >= 1)) {
          return { isError: true, content: 'autopilot.runs must be a whole number of at least 1' }
        }
        return {
          content:
            'Drafted. The user can open it in a new chat from the card and approve it there; it does not ' +
            'apply to this chat. Tell them what it covers in one or two sentences.',
          data: { draft },
        }
      },
    })

    k.context.add({
      id: 'mandates',
      requiresTools: true,
      /** What runs without asking in this chat, and what is left of it. */
      system: (session: string) => {
        const m = inForce(k.log.readAll(session), Date.now() / 1000)
        if (!m) {
          return null
        }
        const left = (m.rules as Array<{ id: string; tool: string; maxCalls?: number }>)
          .map(
            (r) =>
              `- ${r.tool}: ${r.maxCalls === undefined ? 'no call limit' : `${Math.max(0, r.maxCalls - (m.used[r.id] || 0))} of ${r.maxCalls} calls left`}`,
          )
          .join('\n')
        return (
          `A mandate approved by the user is active in this chat ("${m.title}", until ` +
          `${new Date(m.expires * 1000).toISOString()}). Calls of these tools that fit its envelope run ` +
          `without asking; any other call, or one outside the envelope, still asks:\n${left}\n` +
          (m.autopilot
            ? `The user also allowed autopilot: up to ${m.autopilot.runs} runs started without a message from them, each of at most ${m.autopilot.maxStepsPerRun} steps. `
            : '') +
          'Do not try to widen it; if you need more, say so and the user can start a new chat.'
        )
      },
    })
  },
}
