/**
 * Side-pane panel "Workspace": pick the open chat's workspace, edit workspaces (one JSON section
 * per plugin, checked by that plugin on save; each workspace is a collapsed row until opened) and
 * save the chat's current setup as a workspace. Redraws when this chat picks a workspace.
 *
 * Example (what the user sees):
 *   This chat uses  [myproject ▾] [Use]
 *   New chats start with  [myproject ▾] [Set]
 *   ▸ myproject  "myproject"   sandbox-podman, sandbox-git
 *   ▾ other      "other"       sandbox-files
 *       { "sandbox-files": { ... } }                        [Save] [Delete]
 */
import type { Mounted, PanelCtx } from '../../../sdk/ui.ts'
import { h, get, post, put, del, MONO } from './dom.ts'

/** GET /api/workspace/workspaces */
interface Listing {
  workspaces: Array<{ id: string; title: string; sections: Record<string, unknown> }>
  /** the workspace new chats start with */
  default: string | null
  plugins: Array<{ plugin: string; version?: string; label?: string; ok: boolean; reason?: string }>
}

/** Mount the panel. */
export function mount(host: HTMLElement, ctx: PanelCtx): Mounted<PanelCtx> {
  const root = h('div', {
    style: 'padding:10px;font-size:13px;display:flex;flex-direction:column;gap:10px',
  })
  host.append(root)
  let api = ctx.api
  let session = ctx.session
  let msg = ''
  /** Workspaces the user has opened (kept across redraws). */
  const open = new Set<string>()
  let off: () => void = () => {}
  let timer: ReturnType<typeof setTimeout> | undefined

  /** Redraw when this chat picks (or re-picks) a workspace, or a workspace changed elsewhere. */
  const listen = () => {
    off()
    off = api.onGlobal('session', (e: { session?: string; kind?: string }) => {
      if (e.kind === 'workspace.select' && e.session === session) {
        clearTimeout(timer)
        timer = setTimeout(() => void draw(), 150)
      }
    })
  }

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
    const dflt = h(
      'select',
      {},
      h('option', { value: '' }, '(global settings)'),
      list.workspaces.map((w) =>
        h('option', { value: w.id, selected: w.id === list.default }, `${w.id} — ${w.title}`),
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
    kids.push(
      h(
        'div',
        { style: 'display:flex;gap:8px;align-items:center' },
        'New chats start with ',
        dflt,
        h(
          'button',
          {
            title: 'Chats that already exist keep what they use now',
            /** Set the workspace new chats start with. */
            onclick: () =>
              act(
                () => put(api, '/api/workspace/default', { workspace: dflt.value || null }),
                dflt.value
                  ? `New chats start with ${dflt.value}.`
                  : 'New chats use the global settings.',
              ),
          },
          'Set',
        ),
      ),
    )
    for (const w of list.workspaces) {
      const ta = h(
        'textarea',
        { rows: '10', style: `${MONO};width:100%;box-sizing:border-box;margin-top:6px` },
        JSON.stringify(w.sections, null, 2),
      ) as HTMLTextAreaElement
      const d = h(
        'details',
        {
          open: open.has(w.id),
          /** Remember whether the row is open across redraws. */
          ontoggle: (ev: Event) => {
            const el = ev.currentTarget as HTMLDetailsElement
            if (el.open) {
              open.add(w.id)
            } else {
              open.delete(w.id)
            }
          },
        },
        h(
          'summary',
          { style: 'cursor:pointer;display:flex;gap:8px;align-items:baseline' },
          h('b', {}, w.id),
          h('span', { style: 'color:var(--muted,#888)' }, w.title),
          h(
            'span',
            { style: 'color:var(--muted,#888)' },
            Object.keys(w.sections).join(', ') || 'empty',
          ),
          w.id === current ? h('span', { style: 'color:var(--accent,#2a7)' }, '● in use') : '',
        ),
        ta,
        h(
          'div',
          { style: 'display:flex;gap:8px;margin-top:6px' },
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
      )
      kids.push(d)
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
  listen()
  void draw()
  return {
    /** The open chat changed. */
    update(c: PanelCtx) {
      api = c.api
      session = c.session
      listen()
      void draw()
    },
    /** Remove the panel and its listener. */
    destroy() {
      off()
      clearTimeout(timer)
      root.remove()
    },
  }
}
