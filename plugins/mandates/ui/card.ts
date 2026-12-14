/**
 * Renderer of the kernel's `mandate` events. A proposed mandate is a card with what it covers (rules
 * as YAML, limits, expiry, commit rule) and Approve / Reject; fields can be narrowed before approving
 * (shorter expiry, fewer calls), never widened. Approving works only before the agent has acted in
 * the chat: the kernel refuses afterwards and the card shows why. Later events (approved, narrowed,
 * revoked, expired, exhausted) are one-line notes.
 *
 * Example (what the user sees):
 *   Mandate: lr sweep — proposed · expires in 12.0 h · commit approved
 *   rules: … (YAML)
 *   expires in [12] h   trainer_train max calls [20]       [Approve] [Reject]
 */
import type { Mounted, RendererCtx } from '../../../sdk/ui.ts'
import { BOX, MONO, call, h, rel, toYaml } from './dom.ts'

/* eslint-disable @typescript-eslint/no-explicit-any -- mandate payloads */

/** Mount the card. */
export function mount(host: HTMLElement, ctx: RendererCtx): Mounted<RendererCtx> {
  let c = ctx
  const root = h('div', {})
  host.append(root)
  /** Draw from the event, with the live state of the mandate for a proposal. */
  const draw = async (err = '') => {
    const p: any = c.event.payload
    if (p.action !== 'proposed') {
      root.replaceChildren(
        h(
          'div',
          { style: 'font-size:12px;color:var(--muted,#888);margin:4px 0' },
          `Mandate "${p.title ?? ''}": ${p.action}${p.reason ? ` (${p.reason})` : ''}`,
        ),
      )
      return
    }
    let live: any = null
    try {
      live = (await call(c.api, 'GET', `/api/mandates/${encodeURIComponent(p.mandate)}`)).mandate
    } catch {
      /* chat gone or offline: show the event as it was */
    }
    const status = live?.status ?? 'proposed'
    const pending = status === 'proposed'
    const hours = h('input', {
      type: 'number',
      step: '0.1',
      min: '0.1',
      value: ((p.expires - Date.now() / 1000) / 3600).toFixed(1),
      style: 'width:70px',
    })
    const caps = (p.rules as any[]).map((r) => ({
      r,
      el: h('input', {
        type: 'number',
        min: '1',
        value: r.maxCalls ?? '',
        placeholder: '∞',
        style: 'width:60px',
      }),
    }))
    const ap: any = p.autopilot
    const apRuns = ap
      ? h('input', { type: 'number', min: '0', value: ap.runs, style: 'width:60px' })
      : null
    /** Approve with the (narrowed) values. */
    const approve = async () => {
      const body: any = {}
      const exp = Date.now() / 1000 + Number(hours.value) * 3600
      if (exp < p.expires - 60) {
        body.expires = Math.floor(exp)
      }
      body.maxCalls = Object.fromEntries(
        caps
          .filter(({ r, el }) => el.value && Number(el.value) < (r.maxCalls ?? Infinity))
          .map(({ r, el }) => [r.id, Number(el.value)]),
      )
      if (ap && apRuns && apRuns.value !== '' && Number(apRuns.value) < ap.runs) {
        body.autopilotRuns = Number(apRuns.value)
      }
      try {
        await call(c.api, 'POST', `/api/mandates/${encodeURIComponent(p.mandate)}/approve`, body)
        draw()
      } catch (e) {
        draw((e as Error).message)
      }
    }
    root.replaceChildren(
      h(
        'div',
        { style: BOX },
        h('b', null, `Mandate: ${p.title}`),
        h(
          'span',
          { style: 'color:var(--muted,#888)' },
          ` — ${status} · expires ${rel(live?.expires ?? p.expires)} · commit ${p.commit}`,
        ),
        h(
          'div',
          { style: MONO + ';margin:6px 0' },
          toYaml({ ...(ap ? { autopilot: ap } : {}), rules: p.rules }),
        ),
        ap
          ? h(
              'div',
              { style: 'font-size:12px;margin-bottom:4px' },
              `Autopilot: the task plugin may start up to ${ap.runs} runs on its own, ` +
                `each up to ${ap.maxStepsPerRun} steps, without a message from you.`,
            )
          : null,
        pending
          ? h(
              'div',
              { style: 'display:flex;gap:10px;align-items:center;flex-wrap:wrap' },
              h('label', null, 'expires in ', hours, ' h'),
              ...caps.map(({ r, el }) => h('label', null, `${r.tool} max calls `, el)),
              ...(apRuns ? [h('label', null, 'autopilot runs ', apRuns)] : []),
              h('button', { onclick: approve }, 'Approve'),
              h(
                'button',
                {
                  /** Reject the proposal. */
                  onclick: () =>
                    call(c.api, 'POST', `/api/mandates/${encodeURIComponent(p.mandate)}/revoke`, {
                      reason: 'rejected',
                    }).then(
                      () => draw(),
                      (e) => draw(e.message),
                    ),
                },
                'Reject',
              ),
            )
          : h(
              'div',
              { style: 'font-size:12px' },
              status === 'active'
                ? `Active. Used: ${JSON.stringify(live.used)}`
                : `This mandate is ${status}.`,
            ),
        pending &&
          h(
            'div',
            { style: 'font-size:12px;color:var(--muted,#888);margin-top:4px' },
            'Approve before sending your first message: once the agent has acted in this chat, a mandate can no longer be approved. Values can only be lowered here.',
          ),
        err && h('div', { style: 'color:#d6453d;margin-top:4px' }, err),
      ),
    )
  }
  void draw()
  return {
    /** Redraw with the new event. */
    update(n) {
      c = n
      void draw()
    },
  }
}

/** Events of one mandate fold into the latest block per action (each is its own line). */
export const foldKey = (e: { seq: number }) => String(e.seq)
