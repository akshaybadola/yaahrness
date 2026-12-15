/**
 * Side-pane panel "Data & repos" for the open chat:
 * - read-only data folders of this session's sandbox (sandbox-podman: pick a sub-folder of a
 *   configured root; posts `sandbox-podman.mounts`; the container restarts on its next use),
 * - git repos: import a branch from a configured root, export a workspace repo for review.
 *
 * Example (what the user sees):
 *   Data folders (read-only, /data)      [data ▾] [sandi ▾] [+ Add]
 *     /data/sandi   data:sandi   ✕
 *   Repos                                 [src ▾] [folder] [branch] [depth] [Import]
 *     ./proj  src:proj main   [Export]
 */
import type { Mounted, PanelCtx } from '../../../sdk/ui.ts'
import { h, get, post, MONO } from './dom.ts'

/** GET /api/sandbox-podman/sessions/:id/mounts */
interface Mounts {
  dir: string
  roots: string[]
  mounts: Array<{ root: string; path: string; as: string; ok: boolean; error?: string }>
  /** set when the list comes from the chat's workspace (no newer list of its own) */
  workspace?: string
}

type Ctx = PanelCtx

/**
 * Mount the panel.
 */
export function mount(host: HTMLElement, ctx: Ctx): Mounted<Ctx> {
  const root = h('div', {
    style: 'padding:10px;font-size:13px;display:flex;flex-direction:column;gap:14px',
  })
  host.append(root)
  let session = ctx.session
  let api = ctx.api
  let msg = ''
  let off: () => void = () => {}
  let timer: ReturnType<typeof setTimeout> | undefined

  /**
   * Redraw when this chat's folders, repos or workspace pick change (a workspace import lands a
   * moment after the pick, so its result line triggers one more).
   */
  const listen = () => {
    off()
    off = api.onGlobal('session', (e: { session?: string; kind?: string }) => {
      const kinds = [
        'workspace.select',
        'sandbox-podman.mounts',
        'sandbox-git.repo',
        'sandbox-git.workspace',
      ]
      if (e.session === session && e.kind && kinds.includes(e.kind)) {
        clearTimeout(timer)
        timer = setTimeout(() => void draw(), 150)
      }
    })
  }

  /** Show a message under the panel. */
  const say = (text: string) => {
    msg = text
    draw()
  }

  /** Section heading with a "Roots…" button opening that plugin's settings. */
  const head = (title: string, plugin: string, tip: string) =>
    h(
      'div',
      { style: 'display:flex;align-items:center;gap:8px;margin:0 0 6px' },
      h('h4', { style: 'margin:0' }, title),
      h('button', { title: tip, onclick: () => api.openSettings?.(plugin) }, '⚙ Roots…'),
    )

  /** Data folders section. */
  async function dataSection() {
    const box = h(
      'section',
      {},
      head(
        'Data folders (read-only)',
        'sandbox-podman',
        'Host folders that may be mounted (Settings → sandbox-podman → Data folder roots)',
      ),
    )
    let m: Mounts
    try {
      m = await get<Mounts>(api, `/api/sandbox-podman/sessions/${session}/mounts`)
    } catch (e) {
      box.append(
        h('div', { style: 'color:var(--muted,#888)' }, `unavailable: ${(e as Error).message}`),
      )
      return box
    }
    if (!m.roots.length) {
      box.append(
        h(
          'div',
          { style: 'color:var(--muted,#888)' },
          'No data roots yet: add host folders under ',
          h('b', {}, '⚙ Roots…'),
          ' (Data folder roots), save and restart.',
        ),
      )
      return box
    }
    if (m.workspace) {
      box.append(
        h(
          'div',
          { style: 'color:var(--muted,#888)' },
          `From workspace "${m.workspace}". Changing the list here gives this chat its own list.`,
        ),
      )
    }
    /** Save the data folders (the sandbox restarts on its next use). */
    const save = async (mounts: Array<{ root: string; path: string; as?: string }>) => {
      try {
        await api.postEvent('sandbox-podman.mounts', { mounts })
        say(
          'Data folders changed: the sandbox restarts on its next use (files in the workspace stay).',
        )
      } catch (e) {
        say((e as Error).message)
      }
    }
    const current = m.mounts.map(({ root: r, path: p, as }) => ({ root: r, path: p, as }))
    for (const [i, x] of m.mounts.entries()) {
      box.append(
        h(
          'div',
          { style: `${MONO};display:flex;gap:8px;align-items:center` },
          `${m.dir}/${x.as}`,
          h('span', { style: 'color:var(--muted,#888)' }, `${x.root}:${x.path}`),
          x.ok ? '' : h('span', { style: 'color:#c0392b' }, x.error),
          h(
            'button',
            { title: 'remove', onclick: () => save(current.filter((_, j) => j !== i)) },
            '✕',
          ),
        ),
      )
    }
    // picker: root, then browse sub-folders
    const rootSel = h('select', {}, ...m.roots.map((r) => h('option', { value: r }, r)))
    const pathIn = h('input', {
      size: 22,
      placeholder: 'sub-folder (empty = whole root)',
      list: 'sbxgit-dirs',
    })
    const dl = h('datalist', { id: 'sbxgit-dirs' })
    /** Fill the folder suggestions with the subfolders of what is typed. */
    const browse = async () => {
      try {
        const parent = pathIn.value.includes('/') ? pathIn.value.replace(/\/[^/]*$/, '') : ''
        const r = await get<{ dirs: string[] }>(
          api,
          `/api/sandbox-podman/roots/${encodeURIComponent(rootSel.value)}?path=${encodeURIComponent(parent)}`,
        )
        dl.replaceChildren(
          ...r.dirs.map((d) => h('option', { value: parent ? `${parent}/${d}` : d })),
        )
      } catch {
        // ignore: no suggestions; the folder can still be typed
      }
    }
    pathIn.addEventListener('focus', browse)
    pathIn.addEventListener('input', () => pathIn.value.endsWith('/') && browse())
    rootSel.addEventListener('change', browse)
    box.append(
      h(
        'div',
        { style: 'display:flex;gap:6px;margin-top:6px;flex-wrap:wrap' },
        rootSel,
        pathIn,
        dl,
        h(
          'button',
          {
            /** Add the chosen folder to the data folders. */
            onclick: () =>
              save([...current, { root: rootSel.value, path: pathIn.value.replace(/\/+$/, '') }]),
          },
          '+ Add',
        ),
      ),
    )
    return box
  }

  /** Repos section. */
  async function repoSection() {
    const box = h(
      'section',
      {},
      head(
        'Git repos',
        'sandbox-git',
        'Host folders whose repos may be imported (Settings → sandbox-git → Repository roots)',
      ),
    )
    let r
    try {
      r = await get(api, `/api/sandbox-git/sessions/${session}/repos`)
    } catch (e) {
      box.append(
        h('div', { style: 'color:var(--muted,#888)' }, `unavailable: ${(e as Error).message}`),
      )
      return box
    }
    for (const x of r.repos) {
      box.append(
        h(
          'div',
          { style: `${MONO};display:flex;gap:8px;align-items:center` },
          `./${x.name}`,
          h('span', { style: 'color:var(--muted,#888)' }, `${x.root}:${x.path} ${x.branch}`),
          h(
            'button',
            {
              title: 'fetch new host commits into refs/remotes/host/<branch>',
              /** Fetch new host commits of this repo into refs/remotes/host/<branch>. */
              onclick: async () => {
                try {
                  const u = await post(api, `/api/sandbox-git/sessions/${session}/import`, {
                    root: x.root,
                    path: x.path,
                    name: x.name,
                  })
                  say(u.unchanged ? 'No new commits.' : `Fetched: ${u.tip}`)
                } catch (e) {
                  say((e as Error).message)
                }
              },
            },
            'Update',
          ),
          h(
            'button',
            {
              /** Export the agent's changes of this repo for review. */
              onclick: async () => {
                try {
                  const e = await post(api, `/api/sandbox-git/sessions/${session}/export`, {
                    name: x.name,
                  })
                  say(
                    e.seq === null
                      ? 'Nothing to export.'
                      : 'Exported: see the chat to review and apply.',
                  )
                } catch (e) {
                  say((e as Error).message)
                }
              },
            },
            'Export',
          ),
        ),
      )
    }
    if (!r.roots.length) {
      box.append(
        h(
          'div',
          { style: 'color:var(--muted,#888)' },
          'No repository roots yet: add host folders under ',
          h('b', {}, '⚙ Roots…'),
          ' (Repository roots), save and restart.',
        ),
      )
      return box
    }
    const rootSel = h('select', {}, ...r.roots.map((x: string) => h('option', { value: x }, x)))
    const pathIn = h('input', { size: 16, placeholder: 'repo folder' })
    const branchIn = h('input', { size: 10, placeholder: 'branch' })
    const depthIn = h('input', { size: 4, type: 'number', min: 0, placeholder: 'depth' })
    const go = h(
      'button',
      {
        /** Import the host repo into the sandbox workspace. */
        onclick: async () => {
          go.disabled = true
          try {
            const p = await post(api, `/api/sandbox-git/sessions/${session}/import`, {
              root: rootSel.value,
              path: pathIn.value.trim(),
              ...(branchIn.value.trim() ? { branch: branchIn.value.trim() } : {}),
              ...(depthIn.value ? { depth: Number(depthIn.value) } : {}),
            })
            say(`Imported as ./${p.name}`)
          } catch (e) {
            say((e as Error).message)
          }
          go.disabled = false
        },
      },
      'Import',
    )
    box.append(
      h(
        'div',
        { style: 'display:flex;gap:6px;margin-top:6px;flex-wrap:wrap' },
        rootSel,
        pathIn,
        branchIn,
        depthIn,
        go,
      ),
    )
    return box
  }

  /** Redraw everything. */
  async function draw() {
    if (!session) {
      root.replaceChildren(h('div', { style: 'color:var(--muted,#888)' }, 'Open a chat.'))
      return
    }
    const parts = await Promise.all([dataSection(), repoSection()])
    const refresh = h(
      'button',
      {
        title: 'Reload (after changing settings)',
        style: 'align-self:flex-end',
        onclick: () => draw(),
      },
      '↻',
    )
    root.replaceChildren(
      refresh,
      ...parts,
      msg ? h('div', { style: 'color:var(--muted,#888)' }, msg) : '',
    )
  }

  listen()
  void draw()
  return {
    /** Props or chat changed. */
    update(c: Ctx) {
      session = c.session
      api = c.api
      listen()
      draw()
    },
    /** Remove the panel. */
    destroy() {
      off()
      clearTimeout(timer)
      root.remove()
    },
  }
}
