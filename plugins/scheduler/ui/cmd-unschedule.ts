/**
 * `/unschedule` slash command: cancel a job of this chat (or `all` of them).
 *
 * Example:
 *   /unschedule j-1a2b3c4d
 *   /unschedule all
 */
import type { CommandCtx, Completion } from '../../../sdk/ui.ts'
import { call } from './common.ts'

/** Cancel the job(s). */
export async function run({ argv, api, ui }: CommandCtx): Promise<void> {
  const id = argv[0]
  if (!id) {
    throw new Error('give a job id (Tab lists them) or all')
  }
  const session = ui.session()
  const ids =
    id === 'all'
      ? (await call(api, 'GET', `/jobs?session=${encodeURIComponent(session || '')}`)).jobs.map(
          (j: any) => j.id,
        )
      : [id]
  for (const x of ids) {
    await call(api, 'DELETE', `/jobs/${encodeURIComponent(x)}`)
  }
  ui.notice(ids.length ? `Cancelled ${ids.join(', ')}` : 'No jobs to cancel')
}

/** Complete this chat's job ids. */
export async function complete({ argv, api, ui }: CommandCtx): Promise<Completion[]> {
  if (argv.length > 1 || !ui.session()) {
    return []
  }
  const { jobs } = await call(api, 'GET', `/jobs?session=${encodeURIComponent(ui.session() ?? '')}`)
  const typed = argv[0] || ''
  return [
    ...jobs.map((j: any) => ({
      value: j.id,
      help: `${j.schedule}: ${j.action.text?.slice(0, 50) || j.action.name || j.action.type}`,
    })),
    ...(jobs.length > 1 ? [{ value: 'all', help: `all ${jobs.length} jobs of this chat` }] : []),
  ].filter((x) => x.value.startsWith(typed))
}
