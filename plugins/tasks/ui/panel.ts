/**
 * Side panel "Tasks": the chat's plan with each task's status, condition, verdict (the measured
 * value) and the mandate's autopilot usage next to it; Approve, Pause or Resume, End plan, and the
 * few things the user may set on a task (unblock, skip, fail).
 *
 * Example (what the user sees):
 *   Plan approved · autopilot on · 3 of 8 runs left
 *   ✔ t1 train lr 3e-5      qwk >= 0.72 → 0.74
 *   ▶ t2 fetch run          attempt 1/2, run 2/3
 *   [Pause] [End plan]
 */
import type { Mounted, PanelCtx } from '../../../sdk/ui.ts'
import { MONO, call, h } from './dom.ts'

/* eslint-disable @typescript-eslint/no-explicit-any -- tasks route payloads */

const ICON: Record<string, string> = {
  pending: '○',
  running: '▶',
  waiting: '⏳',
  done: '✔',
  failed: '✖',
  skipped: '⤼',
  blocked: '✋',
}

/** A condition in words. */
const cond = (c: any) =>
  `${c.tool} → ${c.path} ${c.op}${c.op === 'exists' ? '' : ' ' + JSON.stringify(c.value)}`

/** Mount the panel. */
export function mount(host: HTMLElement, ctx: PanelCtx): Mounted<PanelCtx> {
  let c = ctx
  const root = h('div', {
    style: 'padding:10px;font-size:13px;display:flex;flex-direction:column;gap:8px',
  })
  host.append(root)
  /** POST to a route of this chat, then redraw. */
  const act = (p: string, body: unknown = {}) =>
    call(c.api, 'POST', `/api/tasks/${encodeURIComponent(c.session!)}${p}`, body)
      .then(() => draw())
      .catch((e) => root.prepend(h('div', { style: 'color:#d6453d' }, (e as Error).message)))
  /** Fetch and draw the chat's plan. */
  const draw = async () => {
    if (!c.session) {
      root.replaceChildren(h('div', null, 'No chat open.'))
      return
    }
    try {
      const { plan, autopilot, decision } = await call(
        c.api,
        'GET',
        `/api/tasks/${encodeURIComponent(c.session)}`,
      )
      if (!plan.tasks.length) {
        root.replaceChildren(
          h('div', null, 'No task plan in this chat. Ask the agent to draft one (task_plan).'),
        )
        return
      }
      const state = plan.aborted
        ? `ended: ${plan.aborted}`
        : plan.finished
          ? 'finished'
          : plan.status === 'draft'
            ? 'draft, not approved'
            : plan.paused
              ? 'approved, paused'
              : 'approved'
      root.replaceChildren(
        h(
          'div',
          null,
          `Plan ${state} · ` +
            (autopilot
              ? `autopilot ${autopilot.left} of ${autopilot.runs} runs left (${autopilot.maxSteps} steps each)`
              : 'no autopilot in the mandate'),
        ),
        ...(decision.act === 'stop' || decision.act === 'off' || decision.act === 'abort'
          ? [h('div', { style: 'color:var(--muted,#888)' }, `autopilot: ${decision.why}`)]
          : []),
        ...plan.tasks.map((t: any) =>
          h(
            'div',
            { style: 'border-top:1px solid var(--border,#3333);padding-top:6px' },
            h('div', null, `${ICON[t.status] ?? '?'} ${t.id} ${t.title}  [${t.status}]`),
            h('div', { style: MONO }, cond(t.success)),
            t.verdict &&
              h(
                'div',
                { style: MONO },
                t.verdict.error
                  ? `could not evaluate: ${t.verdict.error}`
                  : `${t.verdict.pass ? 'pass' : 'fail'}: measured ${JSON.stringify(t.verdict.value)}`,
              ),
            (t.status === 'running' || t.status === 'waiting' || t.attempt > 1) &&
              h(
                'div',
                { style: 'color:var(--muted,#888)' },
                `attempt ${t.attempt}/2 · runs ${t.runs}/${t.maxRuns}` +
                  (t.wait ? ` · waiting on ${t.wait.on} ${t.wait.ref ?? ''}` : ''),
              ),
            (t.note || t.reason) &&
              h('div', { style: 'color:var(--muted,#888)' }, t.reason || t.note),
            t.status === 'blocked' &&
              h(
                'button',
                { onclick: () => act(`/tasks/${t.id}`, { status: 'pending' }) },
                'Unblock',
              ),
            t.status !== 'done' &&
              t.status !== 'skipped' &&
              h('button', { onclick: () => act(`/tasks/${t.id}`, { status: 'skipped' }) }, 'Skip'),
          ),
        ),
        h(
          'div',
          { style: 'display:flex;gap:6px' },
          plan.status === 'draft' &&
            h('button', { onclick: () => act('/approve') }, 'Approve plan'),
          plan.status === 'approved' &&
            !plan.aborted &&
            !plan.finished &&
            h(
              'button',
              { onclick: () => act('/pause', { paused: !plan.paused }) },
              plan.paused ? 'Resume' : 'Pause',
            ),
          !plan.aborted &&
            !plan.finished &&
            h('button', { onclick: () => act('/abort') }, 'End plan'),
        ),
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
