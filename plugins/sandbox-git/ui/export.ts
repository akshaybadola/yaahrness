/**
 * Chat block for `sandbox-git.export` (with its `sandbox-git.applied` events folded in): the commits,
 * changed files and the patch, download links, and "Apply to my machine" — the only way an export
 * reaches the host (POST /api/sandbox-git/sessions/:id/apply, a user action).
 *
 * Example (what the user sees):
 *   📦 proj — 2 commits + uncommitted · 2 files changed, 3 insertions(+)
 *   [Show patch] [⬇ .patch] [⬇ .bundle]   Apply to: src:proj  as branch [agent/mx2o-42] [Apply]
 *   ✓ applied to src:proj as agent/mx2o-42 (3f2a1c9)
 */
import type { Mounted, RendererCtx, UiEvent } from '../../../sdk/ui.ts'
import { h, post, MONO } from './dom.ts'

/** `sandbox-git.export` payload. */
interface Export {
  repo: string
  origin: { root: string; path: string; branch: string } | null
  base: string | null
  head: string
  uncommitted: boolean
  stat: string
  files: Array<{ status: string; path: string }>
  commits: Array<{ sha: string; subject: string }>
  bundle: string
  patch: string
}

/** `sandbox-git.applied` payload. */
interface Applied {
  seq: number
  root: string
  path: string
  branch: string
  head: string
  created: boolean
}

type Ctx = RendererCtx<Export>

/** Group applied events with their export. */
export const foldKey = (e: UiEvent): unknown =>
  e.kind === 'sandbox-git.export' ? e.seq : e.payload?.seq

const MAX_LINES = 3000

/**
 * Colour a unified diff (format-patch output) line by line.
 */
function patchView(text: string) {
  const pre = h('pre', {
    style: `${MONO};max-height:420px;overflow:auto;margin:6px 0;padding:6px;background:var(--code-bg,rgba(127,127,127,.08));border-radius:6px`,
  })
  const lines = text.split('\n')
  for (const line of lines.slice(0, MAX_LINES)) {
    let color = ''
    if (line.startsWith('+') && !line.startsWith('+++')) {
      color = 'color:#2a8a3e'
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      color = 'color:#c0392b'
    } else if (line.startsWith('@@') || line.startsWith('diff --git') || line.startsWith('From ')) {
      color = 'color:var(--muted,#888)'
    }
    pre.append(h('div', { style: color }, line || ' '))
  }
  if (lines.length > MAX_LINES) {
    pre.append(
      h(
        'div',
        { style: 'color:var(--muted,#888)' },
        `… ${lines.length - MAX_LINES} more lines (download the patch)`,
      ),
    )
  }
  return pre
}

/**
 * Mount the block.
 */
export function mount(host: HTMLElement, ctx: Ctx): Mounted<Ctx> {
  const root = h('div', {
    style:
      'border:1px solid var(--border,#ddd);border-radius:8px;padding:8px 10px;margin:4px 0;font-size:13px',
  })
  host.append(root)
  let patchText: string | null = null
  let showPatch = false
  let busy = false
  let error = ''
  let cur = ctx

  /** Draw for the current context. */
  function render() {
    const { event, related = [], api, session } = cur
    const p = event.payload
    const applied = related.filter((e): e is UiEvent<Applied> => e.kind === 'sandbox-git.applied')
    root.replaceChildren()
    const what = `${p.commits.length} commit${p.commits.length === 1 ? '' : 's'}${p.uncommitted ? ' + uncommitted' : ''}`
    root.append(
      h(
        'div',
        {},
        h('b', {}, `📦 ${p.repo}`),
        ` — ${what}`,
        p.stat ? h('span', { style: 'color:var(--muted,#888)' }, ` · ${p.stat}`) : '',
      ),
    )
    if (p.commits.length) {
      root.append(
        h(
          'div',
          { style: `${MONO};margin:4px 0` },
          ...p.commits.slice(0, 20).map((c) => h('div', {}, `${c.sha}  ${c.subject}`)),
        ),
      )
    }
    if (p.files.length) {
      root.append(
        h(
          'details',
          {},
          h('summary', { style: 'cursor:pointer' }, `${p.files.length} file(s)`),
          h('div', { style: MONO }, ...p.files.map((f) => h('div', {}, `${f.status}\t${f.path}`))),
        ),
      )
    }
    const bar = h('div', {
      style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:6px',
    })
    bar.append(
      h(
        'button',
        {
          /** Show or hide the patch text (fetched from the blob store on first use). */
          onclick: async () => {
            showPatch = !showPatch
            if (showPatch && patchText === null) {
              const r = await api.fetch(`/api/blobs/${p.patch}`)
              patchText = await r.text()
            }
            render()
          },
        },
        showPatch ? 'Hide patch' : 'Show patch',
      ),
      h(
        'a',
        { href: api.url(`/api/blobs/${p.patch}`), download: `${p.repo}-${event.seq}.patch` },
        '⬇ .patch',
      ),
      h(
        'a',
        { href: api.url(`/api/blobs/${p.bundle}`), download: `${p.repo}-${event.seq}.bundle` },
        '⬇ .bundle',
      ),
    )
    root.append(bar)
    if (showPatch && patchText !== null) {
      root.append(patchView(patchText))
    }
    for (const a of applied) {
      root.append(
        h(
          'div',
          { style: 'margin-top:6px;color:#2a8a3e' },
          `✓ applied to ${a.payload.root}:${a.payload.path} as ${a.payload.branch} (${a.payload.head.slice(0, 7)})${a.payload.created ? ' — new repo' : ''}`,
        ),
      )
    }
    // apply form
    const form = h('form', {
      style: 'display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-top:6px',
    })
    const rootIn = h('input', { size: 8, placeholder: 'root', value: p.origin?.root ?? '' })
    const pathIn = h('input', { size: 18, placeholder: 'folder', value: p.origin?.path ?? '' })
    const branchIn = h('input', {
      size: 18,
      value: `agent/${(session || '').slice(0, 8)}-${event.seq}`,
    })
    form.append(
      'Apply to my machine:',
      rootIn,
      ':',
      pathIn,
      'as branch',
      branchIn,
      h('button', { type: 'submit', disabled: busy }, busy ? 'Applying…' : 'Apply'),
    )
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault()
      busy = true
      error = ''
      render()
      try {
        await post(api, `/api/sandbox-git/sessions/${session}/apply`, {
          seq: event.seq,
          root: rootIn.value.trim(),
          path: pathIn.value.trim(),
          branch: branchIn.value.trim(),
        })
      } catch (e) {
        error = (e as Error).message
      }
      busy = false
      render()
    })
    root.append(form)
    if (!p.base) {
      root.append(
        h(
          'div',
          { style: 'color:var(--muted,#888);font-size:12px' },
          'Made in the sandbox: choose a new folder; it becomes a new repo.',
        ),
      )
    }
    if (error) {
      root.append(h('div', { style: 'color:#c0392b;margin-top:4px' }, error))
    }
  }

  render()
  return {
    /** New related events (applied). */
    update(c: Ctx) {
      cur = c
      render()
    },
    /** Remove the block. */
    destroy() {
      root.remove()
    },
  }
}
