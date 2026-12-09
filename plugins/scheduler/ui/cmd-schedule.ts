/**
 * `/schedule` slash command: create a job in this chat.
 *
 * Example:
 *   /schedule in 20m check job r1 and summarize
 *   /schedule every 1h --max 12 --tools ask poll the trainer
 *   /schedule weekdays 09:00 summarize yesterday's runs
 *   /schedule cron "0,30 9-18 * * 1-5" --skip-busy check the egress log
 *   /schedule every 10m --tool trainer_status --args '{"run":"r1"}' --max 30
 */
import type { CommandCtx, Completion } from '../../../sdk/ui.ts'
import { call, parseArgs } from './common.ts'
import { USAGE } from './usage.ts'

const KINDS = [
  { value: 'in', help: 'once, after a delay: in 20m', keepOpen: true },
  { value: 'at', help: 'once: at 09:00, at 2026-12-05 09:00', keepOpen: true },
  { value: 'every', help: 'repeating: every 1h', keepOpen: true },
  { value: 'daily', help: 'repeating: daily 09:00', keepOpen: true },
  { value: 'weekdays', help: 'repeating: weekdays 09:00', keepOpen: true },
  { value: 'cron', help: 'repeating: cron "0 9 * * 1-5"', keepOpen: true },
]
const OPTS: Array<[string, string]> = [
  ['--max', 'stop after N runs'],
  ['--until', 'stop at a time or after a duration (8h)'],
  ['--tools', 'ask or off: stricter tool use than the chat'],
  ['--skip-busy', 'skip a run when the agent is busy (default: queue)'],
  ['--missed', 'once or skip: runs missed while the harness was down'],
  ['--max-late', 'with --missed once: give up if later than this (2h)'],
  ['--on-approval', 'wait, deny or a timeout (10m) when a run needs approval'],
  ['--tool', 'run a tool instead of a prompt (with --args JSON)'],
  ['--plugin', 'run a plugin action (with --args JSON)'],
  ['--wake', 'run the agent without a new message'],
]

/** Create the job. */
export async function run({ argv, api, ui }: CommandCtx): Promise<void> {
  if (!argv.length || argv[0] === 'help') {
    // bare /schedule and /schedule help (--help: the dispatcher)
    return ui.show(USAGE.schedule, { title: 'Help: /schedule' })
  }
  const body = parseArgs(argv)
  const session = await ui.ensureSession()
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
  const { job, warnings } = await call(api, 'POST', '/jobs', { ...body, session, tz })
  ui.notice(
    `Scheduled ${job.id} (${job.schedule}); next: ${job.upcoming.join(', ') || job.next_text}` +
      (warnings.length ? `. Note: ${warnings.join('; ')}` : ''),
  )
}

/** Complete the schedule kind, then options. */
export function complete({ argv }: CommandCtx): Completion[] {
  const last = argv[argv.length - 1] || ''
  if (argv.length <= 1) {
    return [...KINDS, { value: 'help', help: 'examples and options' }].filter((k) =>
      k.value.startsWith(last),
    )
  }
  if (last.startsWith('-')) {
    return OPTS.filter(([o]) => o.startsWith(last)).map(([value, help]) => ({
      value,
      help,
      keepOpen: true,
    }))
  }
  return []
}
