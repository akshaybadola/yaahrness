/**
 * `/workspace` slash command: pick this chat's workspace, or open the panel.
 *
 * Example:
 *   /workspace              opens the panel
 *   /workspace myproject    uses "myproject" in this chat
 *   /workspace none         back to the global settings
 */
import type { CommandCtx } from '../../../sdk/ui.ts'
import { get } from './dom.ts'

/** Ids of the saved workspaces. */
async function ids(api: CommandCtx['api']): Promise<string[]> {
  const r = await get<{ workspaces: Array<{ id: string }> }>(api, '/api/workspace/workspaces')
  return r.workspaces.map((w) => w.id)
}

/** Pick a workspace (or open the panel without an argument). */
export async function run({ argv, api, ui }: CommandCtx): Promise<void> {
  const want = argv[0]
  if (!want) {
    api.openPanel('workspace', {})
    return
  }
  const id = want === 'none' ? null : want
  if (id && !(await ids(api)).includes(id)) {
    throw new Error(`no workspace "${id}"`)
  }
  await ui.ensureSession()
  await api.postEvent('workspace.select', { workspace: id })
  ui.notice(
    id
      ? `This chat uses workspace "${id}". Data folders and limits apply from the next sandbox start.`
      : 'This chat uses the global settings.',
  )
}

/** Complete workspace ids. */
export async function complete({ api }: CommandCtx): Promise<string[]> {
  return ['none', ...(await ids(api))]
}
