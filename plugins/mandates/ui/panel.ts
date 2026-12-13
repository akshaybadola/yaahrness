/**
 * Side panel "Mandate": the open chat's mandate with its uses and a Revoke button, and the
 * narrowing the kernel allows (earlier expiry, lower call limits). Widening is not offered: start
 * a new chat for that.
 *
 * Example (what the user sees):
 *   lr sweep — active · expires in 11.2 h · commit approved
 *   trainer_train   7 / 20 calls      [lower limit…]
 *   Recent uses: 14:02 trainer_train r1 …
 *   [Revoke]
 */
import type { Mounted, PanelCtx } from '../../../sdk/ui.ts'
import { MONO, call, h, rel } from './dom.ts'

/* eslint-disable @typescript-eslint/no-explicit-any -- mandate payloads */

/** Mount the panel. */
export function mount(host: HTMLElement, ctx: PanelCtx): Mounted<PanelCtx> {
  let c = ctx
  const root = h('div', {
    style: 'padding:10px;font-size:13px;display:flex;flex-direction:column;gap:10px',
  })
  host.append(root)
  /** Fetch and draw the chat's mandate. */
  const draw = async () => {
    if (!c.session) {
      root.replaceChildren(h('div', null, 'No chat open.'))
      return
    }
    try {
      const { mandates } = await call(
        c.api,
        'GET',
        `/api/mandates?session=${encodeURIComponent(c.session)}`,
      )
      const m =
        mandates.find((x: any) => x.status === 'active' || x.status === 'proposed') ?? mandates[0]
      if (!m) {
        root.replaceChildren(
          h(
            'div',
            null,
            'No mandate in this chat. Ask the agent to draft one (mandate_propose), then start a new chat from its card.',
          ),
        )
        return
      }
      const { uses } = await call(c.api, 'GET', `/api/mandates/${encodeURIComponent(m.id)}/uses`)
      root.replaceChildren(
        h(
          'div',
          null,
          h('b', null, m.title),
          ` — ${m.status} · expires ${rel(m.expires)} · commit ${m.commit}`,
        ),
        ...(m.autopilot
          ? [
              h(
                'div',
                { style: MONO },
                `autopilot: up to ${m.autopilot.runs} runs of ${m.autopilot.maxStepsPerRun} steps (used: see Tasks)`,
              ),
            ]
          : []),
        ...m.rules.map((r: any) =>
          h(
            'div',
            { style: MONO },
            `${r.tool}   ${m.used[r.id] || 0} / ${r.maxCalls ?? '∞'} calls`,
          ),
        ),
        h('div', { style: 'color:var(--muted,#888)' }, 'Recent uses'),
        h(
          'div',
          { style: MONO },
          uses
            .slice(-8)
            .map(
              (u: any) =>
                `${new Date(u.ts * 1000).toLocaleTimeString([], { hour12: false })} ${u.payload.tool} (${u.payload.rule})`,
            )
            .join('\n') || 'none yet',
        ),
        ...(m.status === 'active' || m.status === 'proposed'
          ? [
              h(
                'button',
                {
                  /** Revoke the mandate. */
                  onclick: () =>
                    call(
                      c.api,
                      'POST',
                      `/api/mandates/${encodeURIComponent(m.id)}/revoke`,
                      {},
                    ).then(() => draw()),
                },
                'Revoke',
              ),
            ]
          : []),
      )
    } catch (e) {
      root.replaceChildren(h('div', { style: 'color:#d6453d' }, (e as Error).message))
    }
  }
  void draw()
  const timer = setInterval(() => void draw(), 5000)
  return {
    /** Redraw for the new chat. */
    update(n) {
      c = n
      void draw()
    },
    /** Stop polling. */
    destroy() {
      clearInterval(timer)
    },
  }
}
