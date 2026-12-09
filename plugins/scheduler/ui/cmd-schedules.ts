/**
 * `/schedules` slash command: list scheduled jobs (this chat, `all` chats, or `removed` ones with
 * the reason each was removed).
 *
 * Example:
 *   /schedules
 *   /schedules removed
 */
import type { CommandCtx, Completion } from '../../../sdk/ui.ts'
import { HEAD, call, row } from './common.ts'

/** Show the jobs as a table. */
export async function run({ argv, api, ui }: CommandCtx): Promise<void> {
  const mode = argv[0] || ''
  const session = mode === 'all' ? '' : ui.session() || ''
  if (!session && mode !== 'all') {
    return ui.notice('No chat is open: /schedules all lists every chat')
  }
  const q = new URLSearchParams({
    ...(session ? { session } : {}),
    ...(mode === 'removed' ? { removed: '1' } : {}),
  })
  const r = await call(api, 'GET', `/jobs?${q}`)
  if (mode === 'removed') {
    const rows = (r.removed || [])
      .slice(-30)
      .reverse()
      .map(
        (x: {
          id: string
          schedule: string
          at: number
          reason: string
          by: string
          runs: number
        }) =>
          `| \`${x.id}\` | ${x.schedule} | ${new Date(x.at).toLocaleString()} | ${x.reason} | ${x.by} | ${x.runs} |`,
      )
    return ui.show(
      rows.length
        ? [
            '| id | schedule | removed | why | by | runs |',
            '|---|---|---|---|---|---|',
            ...rows,
          ].join('\n')
        : 'No removed jobs.',
    )
  }
  ui.show(
    r.jobs.length
      ? [...HEAD, ...r.jobs.map(row)].join('\n') +
          '\n\n`/unschedule <id>` cancels one; `/schedules removed` shows what was removed and why.'
      : 'No scheduled jobs. `/schedule in 20m <prompt>` makes one.',
  )
}

/** Complete the mode. */
export function complete({ argv }: CommandCtx): Completion[] {
  return argv.length > 1
    ? []
    : [
        { value: 'all', help: 'every chat' },
        { value: 'removed', help: 'removed jobs and why' },
      ].filter((x) => x.value.startsWith(argv[0] || ''))
}
