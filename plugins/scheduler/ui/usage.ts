/**
 * Help text (with examples) of the scheduler's slash commands: contributed as `usage` with each
 * `ui.command` (index.js) and shown by `/help schedule`, `/schedule --help`, `/schedule help` and a
 * bare `/schedule`.
 *
 * Example:
 *   import { USAGE } from './usage.ts'
 *   ui.show(USAGE.schedule)
 */
export const USAGE = {
  schedule: `Run a prompt in this chat later or repeatedly. The schedule comes first, then options, then the prompt.

**Once**
\`\`\`
/schedule in 20m check job r1 and summarize the loss
/schedule in 1h30m remind me to restart the trainer
/schedule at 09:00 standup summary of yesterday's runs
/schedule at 2026-12-05 18:30 compare the two runs
\`\`\`
**Repeating** (needs \`--max\` or \`--until\` only when the agent creates it)
\`\`\`
/schedule every 1h --max 12 poll the trainer and report failures
/schedule every 30m --until 8h check the download
/schedule daily 09:00 summarize new papers
/schedule weekdays 18:00 --tools off write a short progress note
/schedule cron "0,30 9-18 * * 1-5" --skip-busy check the egress log
\`\`\`
**Other actions**
\`\`\`
/schedule every 10m --tool trainer_status --args '{"run":"r1"}' --max 30
/schedule in 30m --wake
/schedule in 1h --plugin sandbox-git.export --args '{"repo":"x"}'
\`\`\`
**Options**

| option | |
|---|---|
| \`--max N\` | stop after N runs |
| \`--until T\` | stop at a time (\`2026-12-06 09:00\`) or after a duration (\`8h\`) |
| \`--tools ask\\|off\` | tool use in the run, stricter than the chat (never \`auto\`) |
| \`--skip-busy\` | skip a run when the agent is busy (default: wait for it) |
| \`--missed once\\|skip\` | runs missed while the harness was down: one catch-up run, or none |
| \`--max-late 2h\` | with \`--missed once\`: no catch-up if later than this |
| \`--on-approval wait\\|deny\\|10m\` | a run needs approval and nobody is there: wait, give up, or wait 10m |
| \`--tool NAME --args JSON\` | call a tool instead of sending a prompt |
| \`--plugin NAME --args JSON\` | run a plugin action |
| \`--wake\` | run the agent without a new message |

Durations: \`s m h d w\`, combined (\`1h30m\`). Times are in your browser's time zone. Repeating jobs run at most once a minute.
See also \`/schedules\`, \`/unschedule\`.`,

  schedules: `List scheduled jobs: next run, what it does, runs so far, who made it.
\`\`\`
/schedules           this chat
/schedules all       every chat
/schedules removed   removed jobs and why (cancelled, completed, expired, session deleted…)
\`\`\``,

  unschedule: `Cancel a scheduled job of this chat.
\`\`\`
/unschedule j-1a2b3c4d   one job (Tab lists this chat's jobs)
/unschedule all          every job of this chat
\`\`\``,
}
