/**
 * Side-pane panel "Workspace": pick the open chat's workspace, edit workspaces (one JSON section
 * per plugin, checked by that plugin on save) and save the chat's current setup as a workspace.
 *
 * Example (what the user sees):
 *   This chat uses  [lm-scorer ▾] [Use]
 *   lm-scorer  "lm_scorer"                        [Save] [Delete]
 *     { "sandbox-podman": { "mounts": [...], "limits": { "cpus": "4" } }, ... }
 */
import type { Mounted, PanelCtx } from '../../../sdk/ui.ts'
import { h, get, post, put, del, MONO } from './dom.ts'

/** GET /api/workspace/workspaces */
interface Listing {
  workspaces: Array<{ id: string; title: string; sections: Record<string, unknown> }>
  plugins: Array<{ plugin: string; version?: string; label?: string; ok: boolean; reason?: string }>
}

/** Mount the panel. */
export function mount(host: HTMLElement, ctx: PanelCtx): Mounted<PanelCtx> {
  const root = h('div', {
    style: 'padding:10px;font-size:13px;display:flex;flex-direction:column;gap:14px',
  })
  host.append(root)
  let api = ctx.api
  let session = ctx.session
  let msg = ''

  /** Run an action, show its error or `done`, redraw. */
  const act = async (fn: () => Promise<unknown>, done: string) => {
    try {
      await fn()
      msg = done
    } catch (e) {
      msg = (e as Error).message
    }
    void draw()
  }

  /** Draw the panel. */
  async function draw() {
    let list: Listing
    let current: string | null = null
    try {
      list = await get<Listing>(api, '/api/workspace/workspaces')
      if (session) {
        current = (
          await get<{ workspace: string | null }>(api, `/api/workspace/sessions/${session}`)
        ).workspace
      }
    } catch (e) {
      root.replaceChildren(h('div', {}, `unavailable: ${(e as Error).message}`))
      return
    }
    const pick = h(
      'select',
      {},
      h('option', { value: '' }, '(global settings)'),
      list.workspaces.map((w) =>
        h('option', { value: w.id, selected: w.id === current }, `${w.id} — ${w.title}`),
      ),
    ) as HTMLSelectElement
    const newId = h('input', { placeholder: 'new id', size: '14' }) as HTMLInputElement
    const kids: Array<Node | string> = [
      h(
        'div',
        { style: 'display:flex;gap:8px;align-items:center' },
        'This chat uses ',
        pick,
        h(
          'button',
          {
            disabled: !session,
            /** Use the picked workspace in this chat. */
            onclick: () =>
              act(
                () => api.postEvent('workspace.select', { workspace: pick.value || null }),
                'Chosen. Data folders and limits apply from the next sandbox start.',
              ),
          },
          'Use',
        ),
      ),
    ]
    for (const w of list.workspaces) {
      const ta = h(
        'textarea',
        { rows: '10', style: `${MONO};width:100%;box-sizing:border-box` },
        JSON.stringify(w.sections, null, 2),
      ) as HTMLTextAreaElement
      kids.push(
        h(
          'section',
          {},
          h(
            'div',
            { style: 'display:flex;gap:8px;align-items:center;margin-bottom:4px' },
            h('b', {}, w.id),
            h('span', { style: 'color:var(--muted,#888)' }, w.title),
            h(
              'button',
              {
                /** Save the edited sections. */
                onclick: () =>
                  act(
                    async () =>
                      put(api, `/api/workspace/workspaces/${w.id}`, {
                        title: w.title,
                        sections: JSON.parse(ta.value),
                      }),
                    `Saved ${w.id}.`,
                  ),
              },
              'Save',
            ),
            h(
              'button',
              {
                /** Delete the workspace. */
                onclick: () =>
                  act(() => del(api, `/api/workspace/workspaces/${w.id}`), `Deleted ${w.id}.`),
              },
              'Delete',
            ),
          ),
          ta,
        ),
      )
    }
    kids.push(
      h(
        'div',
        { style: 'display:flex;gap:8px;align-items:center' },
        newId,
        h(
          'button',
          {
            /** Create an empty workspace. */
            onclick: () =>
              act(
                () => put(api, `/api/workspace/workspaces/${newId.value}`, { sections: {} }),
                'Created.',
              ),
          },
          'New empty',
        ),
        h(
          'button',
          {
            disabled: !session,
            title: 'Save this chat’s data folders, rules, repos and plugin switches as a workspace',
            /** Save this chat's setup as a workspace. */
            onclick: () =>
              act(
                () =>
                  post(api, `/api/workspace/workspaces/${newId.value}/from-session/${session}`, {}),
                'Saved from this chat.',
              ),
          },
          'Save this chat as…',
        ),
      ),
      h(
        'div',
        { style: 'color:var(--muted,#888)' },
        'Managed plugins: ',
        list.plugins
          .map((p) => (p.ok ? `${p.plugin} ${p.version}` : `${p.plugin} (off: ${p.reason})`))
          .join(', ') || 'none registered',
      ),
      msg ? h('div', {}, msg) : '',
    )
    root.replaceChildren(...kids)
  }
  void draw()
  return {
    /** Show the new chat. */
    update(c: PanelCtx) {
      api = c.api
      session = c.session
      void draw()
    },
  }
}
