/**
 * Tool card of `mandate_propose`: the agent's draft as YAML and a button that opens it in a NEW chat
 * (POST /api/mandates without a session). The draft never applies to the chat it was written in:
 * it is approved on the new chat's card, before the agent has acted there.
 *
 * Example (what the user sees):
 *   Mandate draft: lr sweep · 12 h · commit approved
 *   rules:
 *     - tool: trainer_train
 *       maxCalls: 20 …
 *   [Start chat with this mandate]
 */
import type { Mounted, ToolCardCtx } from '../../../sdk/ui.ts'
import { BOX, MONO, call, h, toYaml } from './dom.ts'

/* eslint-disable @typescript-eslint/no-explicit-any -- the agent's arguments */

/** Mount the card. */
export function mount(host: HTMLElement, ctx: ToolCardCtx): Mounted<ToolCardCtx> {
  let c = ctx
  const root = h('div', { style: BOX })
  host.append(root)
  /** Draw the draft from the call's arguments. */
  const draw = (err = '') => {
    const a: any = c.call.args || {}
    const failed = c.call.status === 'error' || c.call.status === 'denied'
    const secs = Math.round((Number(a.hours) || 6) * 3600)
    root.replaceChildren(
      h('b', null, `Mandate draft: ${a.title ?? ''}`),
      h(
        'span',
        { style: 'color:var(--muted,#888)' },
        ` · ${Number(a.hours) || 6} h · commit ${a.commit || 'approved'}`,
      ),
      h(
        'div',
        { style: MONO + ';margin:6px 0' },
        toYaml({
          ...(a.autopilot ? { autopilot: a.autopilot } : {}),
          ...(a.tasks?.length ? { tasks: a.tasks } : {}),
          rules: a.rules ?? [],
        }),
      ),
      failed
        ? h('div', { style: 'color:#d6453d' }, 'The draft was refused; see the tool result.')
        : h(
            'button',
            {
              /** Post the draft; the kernel makes a new chat for it. */
              onclick: async () => {
                try {
                  const r = await call(c.api, 'POST', '/api/mandates', {
                    title: a.title,
                    expires: Math.floor(Date.now() / 1000) + secs,
                    commit: a.commit,
                    ...(a.autopilot ? { autopilot: a.autopilot } : {}),
                    rules: a.rules,
                  })
                  if (a.tasks?.length) {
                    // the plan goes to the tasks plugin (not the chat log); approving the mandate
                    // approves it, and the agent cannot change an approved plan
                    await call(c.api, 'PUT', `/api/tasks/${encodeURIComponent(r.session)}/plan`, {
                      tasks: a.tasks,
                      seed: true,
                    }).catch((e: Error) => {
                      throw new Error(
                        `the mandate chat was created, but its tasks were not saved: ${e.message}`,
                      )
                    })
                  }
                  c.api.openChat(r.session)
                } catch (e) {
                  draw((e as Error).message)
                }
              },
            },
            'Start chat with this mandate',
          ),
      err && h('div', { style: 'color:#d6453d;margin-top:4px' }, err),
    )
  }
  draw()
  return {
    /** Redraw with the new call state. */
    update(n) {
      c = n
      draw()
    },
  }
}
