/**
 * Shared helpers of the scheduler's slash commands: call the scheduler routes, list this chat's
 * jobs, read the `/schedule` arguments.
 *
 * Example:
 *   const { jobs } = await call(api, 'GET', `/jobs?session=${api.session}`)
 *   parseArgs(['every', '1h', '--max', '12', 'check', 'the', 'loss'])
 *   // {when: 'every 1h', max_runs: 12, prompt: 'check the loss'}
 */
import type { UiApi } from '../../../sdk/ui.ts'

/* eslint-disable @typescript-eslint/no-explicit-any -- JSON of the scheduler's own routes */

/**
 * Call a scheduler route and return its JSON (throws with the server's message).
 */
export async function call(api: UiApi, method: string, path: string, body?: unknown): Promise<any> {
  const r = await api.fetch(`/api/scheduler${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? null : JSON.stringify(body),
  })
  const j: any = await r.json().catch(() => ({}))
  if (!r.ok) {
    throw new Error(j.error?.message || `${r.status} ${r.statusText}`)
  }
  return j
}

/** How many argv items the schedule takes, from argv[0]. */
function whenLength(argv: string[]): number {
  const [kind, a, b] = argv
  switch ((kind || '').toLowerCase()) {
    case 'in':
    case 'every':
      return 2
    case 'at':
      return /^\d{4}-\d{2}-\d{2}$/.test(a || '') && /^\d{1,2}:\d{2}/.test(b || '') ? 3 : 2
    case 'daily':
    case 'weekdays':
      return a === 'at' ? 3 : 2
    case 'cron':
      return (a || '').includes(' ') ? 2 : 6
    default:
      throw new Error(
        'start with in, at, every, daily, weekdays or cron (/schedule help: examples)',
      )
  }
}

const FLAGS: Record<string, string> = {
  '--max': 'max_runs',
  '--until': 'until',
  '--tools': 'tools',
  '--missed': 'missed',
  '--max-late': 'max_late',
  '--on-approval': 'on_approval',
  '--tool': 'tool',
  '--plugin': 'plugin',
  '--args': 'args',
}

/**
 * Read `/schedule` arguments: the schedule, then flags, then the prompt.
 */
export function parseArgs(argv: string[]): Record<string, any> {
  const n = whenLength(argv)
  if (argv.length < n) {
    throw new Error(`incomplete schedule: ${argv.join(' ')}`)
  }
  const body: Record<string, any> = { when: argv.slice(0, n).join(' ') }
  let i = n
  const opt: Record<string, any> = {}
  while (i < argv.length && (argv[i] as string).startsWith('--')) {
    const f = argv[i] as string
    if (f === '--skip-busy') {
      body.if_busy = 'skip'
      i++
    } else if (f === '--wake') {
      opt.wake = true
      i++
    } else if (Object.hasOwn(FLAGS, f)) {
      if (i + 1 >= argv.length) {
        throw new Error(`${f} needs a value`)
      }
      opt[FLAGS[f] as string] = argv[i + 1]
      i += 2
    } else {
      throw new Error(`unknown option ${f}`)
    }
  }
  const prompt = argv.slice(i).join(' ')
  for (const key of ['until', 'tools', 'missed', 'max_late', 'on_approval']) {
    if (opt[key] != null) {
      body[key] = opt[key]
    }
  }
  if (opt.max_runs != null) {
    body.max_runs = Number(opt.max_runs)
  }
  const args = opt.args ? JSON.parse(opt.args) : {}
  if (opt.tool) {
    body.action = { type: 'tool', name: opt.tool, args }
  } else if (opt.plugin) {
    body.action = { type: 'plugin', name: opt.plugin, args }
  } else if (opt.wake) {
    body.action = { type: 'wake' }
  } else if (prompt) {
    body.prompt = prompt
  } else {
    throw new Error('give a prompt (or --tool, --plugin, --wake)')
  }
  return body
}

/** One markdown table row of a job summary. */
export function row(j: any): string {
  const a = j.action
  const what =
    a.type === 'prompt'
      ? `prompt "${a.text.slice(0, 60)}${a.text.length > 60 ? '…' : ''}"${a.tools !== 'chat' ? ` (tools ${a.tools})` : ''}`
      : a.type === 'wake'
        ? 'wake'
        : `${a.type} ${a.name}`
  const when = j.paused ? `paused (${j.paused})` : j.next_text || ''
  const runs = `${j.runs}${j.max_runs ? `/${j.max_runs}` : ''}`
  return `| \`${j.id}\` | ${j.schedule} | ${when} | ${what.replace(/\|/g, '\\|')} | ${runs} | ${j.created_by} |`
}

export const HEAD = ['| id | schedule | next | does | runs | by |', '|---|---|---|---|---|---|']
