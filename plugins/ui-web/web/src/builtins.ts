/**
 * The composer's built-in slash commands. Each is `{name, aliases?, args?, help, run, complete?}`;
 * `run({argv, rest, api, ui})` gets the host API (`ctx.api`, docs/UI_CONTRACT.md) and `ui`, the
 * app-side actions App.tsx provides:
 *
 *   notice(text)            one-line notice (errors, confirmations)
 *   show(markdown)          a dismissable output box above the composer (lists, tables)
 *   session()               the open chat's id or null
 *   ensureSession()         that id, creating a chat when none is open
 *   running()               is the agent running in the open chat?
 *   events()                the open chat's events
 *   stats()                 usageStats(events) (events.ts)
 *   settings()              current settings; models() the provider's models; effortOptions [[v, label]]
 *   setModel(m), setEffort(e), setTools(t)
 *   newChat(), fork(title?), archive(), rename(title), exportChat('json'|'md')
 *   retry(), regenerate(), stop()
 *   pickFiles()             open the composer's file picker (needs the key press as user gesture)
 *   pluginOff(id), commands()  the command table (for /help)
 *
 * Example:
 *   const commands = buildRegistry(BUILTINS, contributed)   // commands.ts
 *   await run(resolve('/tools ask', commands), { api, ui })
 */
import * as http from './api.ts'
import { helpText, lastArg, listCommands, matching } from './commands.ts'
import type { AppUi, Builtin, RunCtx, ToolsMode } from './types.ts'

/** Is it a tool mode? */
const isToolsMode = (x: unknown): x is ToolsMode => x === 'ask' || x === 'auto' || x === 'off'

/** Compact token count: 950, 12.3k, 1.05M. */
const fmtTok = (n: number) =>
  n >= 1e6
    ? `${(n / 1e6).toFixed(2)}M`
    : n >= 1e4
      ? `${Math.round(n / 1e3)}k`
      : n >= 1e3
        ? `${(n / 1e3).toFixed(1)}k`
        : String(n ?? 0)

/** The open chat's id, or an Error the dispatcher shows. */
function needSession(ui: AppUi): string {
  const id = ui.session()
  if (!id) {
    throw new Error('no chat is open')
  }
  return id
}

/** Refuse while the agent runs (actions that rewrite or reshape the chat). */
function notRunning(ui: AppUi) {
  if (ui.running()) {
    throw new Error('the agent is running (Stop first)')
  }
}

/** Escape `|` for a markdown table cell. */
const cell = (s: unknown) => String(s ?? '').replace(/\|/g, '\\|')

/** Tool calls waiting for approval in the open chat, oldest first. */
async function pendingHere(ui: AppUi) {
  const id = ui.session()
  if (!id) {
    return []
  }
  const { approvals } = await http.pendingApprovals()
  return approvals.filter((a) => a.session === id)
}

/** Completion for a pending call id (first argument of /approve and /deny). */
async function completePending({ argv, ui }: RunCtx) {
  if (argv.length > 1) {
    return []
  }
  const list = await pendingHere(ui)
  return matching(
    [
      ...list.map((a) => ({ value: a.call_id, help: `${a.tool} (${a.owner})` })),
      ...(list.length > 1 ? [{ value: 'all', help: `all ${list.length} pending calls` }] : []),
    ],
    lastArg(argv),
  )
}

/**
 * Approve or deny pending calls: `[callId|all] [rest…]`. No id: the oldest pending call.
 */
async function decideCalls(granted: boolean, { argv, ui }: RunCtx) {
  const session = needSession(ui)
  const list = await pendingHere(ui)
  if (!list.length) {
    return ui.notice('No tool call is waiting for approval in this chat')
  }
  let [which, ...rest] = argv
  let always = false
  if (which === '--always' || which === '-a') {
    always = true
    which = rest.shift()
  }
  let targets = which === 'all' ? list : list.filter((a) => which && a.call_id === which)
  if (!targets.length) {
    if (granted && which) {
      throw new Error(`no pending call ${which}`)
    }
    // no id (or, for /deny, the first word starts the reason): the oldest pending call
    targets = list.slice(0, 1)
    if (which) {
      rest.unshift(which)
    }
  }
  const reason = granted ? undefined : rest.join(' ') || undefined
  for (const a of targets) {
    await http.decide(session, a.call_id, {
      granted,
      remember: granted && always,
      ...(reason ? { reason } : {}),
    })
  }
  ui.notice(
    `${granted ? 'Approved' : 'Denied'}: ${targets.map((a) => a.tool).join(', ')}${always ? ' (always)' : ''}`,
  )
}

export const BUILTINS: Builtin[] = [
  {
    name: 'help',
    aliases: ['?'],
    args: '[command]',
    help: 'list commands, or show one',
    /** Show the command list as a table. */
    run({ argv, ui }) {
      const table = ui.commands()
      if (argv[0]) {
        const cmd = table[argv[0].replace(/^\//, '')]
        if (!cmd) {
          throw new Error(`no command ${argv[0]}`)
        }
        return ui.show(helpText(cmd), { title: `Help: /${cmd.primary}` })
      }
      const rows = listCommands(table).map(
        (c) =>
          `| \`/${c.primary}${c.args ? ` ${cell(c.args)}` : ''}\` | ${cell(c.help)} | ${c.plugin || ''} |`,
      )
      ui.show(
        ['| command | | plugin |', '|---|---|---|', ...rows].join('\n') +
          '\n\n`/help <command>` or `/<command> --help` shows a command with examples. ' +
          'Tab or Enter picks a suggestion; `//text` sends a message that starts with `/`.',
        { title: 'Help: commands' },
      )
    },
    /** Complete command names. */
    complete: ({ argv, ui }) =>
      argv.length > 1
        ? []
        : matching(
            listCommands(ui.commands()).map((c) => ({ value: c.primary, help: c.help })),
            lastArg(argv).replace(/^\//, ''),
          ),
  },
  {
    name: 'new',
    aliases: ['clear'],
    help: 'start a new chat (same model and settings)',
    /** Open a new chat. */
    run: ({ ui }) => ui.newChat(),
  },
  {
    name: 'fork',
    args: '[title]',
    help: 'copy this chat up to now into a new chat and switch to it',
    /** Fork at the latest event. */
    run({ rest, ui }) {
      needSession(ui)
      notRunning(ui)
      return ui.fork(rest || undefined)
    },
  },
  {
    name: 'title',
    aliases: ['rename'],
    args: '<title>',
    help: 'rename this chat',
    /** Rename the open chat. */
    run({ rest, ui }) {
      needSession(ui)
      if (!rest) {
        throw new Error('give a title')
      }
      return ui.rename(rest)
    },
  },
  {
    name: 'archive',
    help: 'archive this chat (restore it from Archived)',
    /** Archive the open chat. */
    run({ ui }) {
      needSession(ui)
      return ui.archive()
    },
  },
  {
    name: 'export',
    args: '[md|json]',
    help: 'download this chat as Markdown (default) or JSON',
    /** Export the open chat. */
    run({ argv, ui }) {
      needSession(ui)
      const kind = (argv[0] || 'md').toLowerCase()
      if (kind !== 'md' && kind !== 'json') {
        throw new Error('md or json')
      }
      return ui.exportChat(kind)
    },
    /** Complete the format. */
    complete: ({ argv }) => (argv.length > 1 ? [] : matching(['md', 'json'], lastArg(argv))),
  },
  {
    name: 'model',
    args: '[name]',
    help: 'show or switch the model',
    /** Show or set the model. */
    run({ argv, ui }) {
      const models = ui.models()
      if (!argv[0]) {
        return ui.show(
          models
            .map((m) => `- ${m === ui.settings().model ? `**${m}** (current)` : m}`)
            .join('\n') || 'No models are configured.',
        )
      }
      const want = argv[0]
      const exact = models.find((m) => m === want)
      const loose = models.filter((m) => m.toLowerCase().includes(want.toLowerCase()))
      const m = exact || (loose.length === 1 ? loose[0] : undefined)
      if (!m) {
        throw new Error(loose.length ? `ambiguous: ${loose.join(', ')}` : `no model ${argv[0]}`)
      }
      ui.setModel(m)
      ui.notice(`Model: ${m}`)
    },
    /** Complete model names of the current provider. */
    complete: ({ argv, ui }) => (argv.length > 1 ? [] : matching(ui.models(), lastArg(argv))),
  },
  {
    name: 'effort',
    args: '[level]',
    help: 'reasoning effort (default, off, minimal, low, medium, high…)',
    /** Show or set the reasoning effort. */
    run({ argv, ui }) {
      const opts = ui.effortOptions
      if (!argv[0]) {
        return ui.notice(`Reasoning effort: ${ui.settings().effort || 'default'}`)
      }
      const v = argv[0] === 'default' ? '' : argv[0]
      if (!opts.some(([o]) => o === v)) {
        throw new Error(`one of ${opts.map(([o]) => o || 'default').join(', ')}`)
      }
      ui.setEffort(v)
      ui.notice(`Reasoning effort: ${v || 'default'}`)
    },
    /** Complete effort levels. */
    complete: ({ argv, ui }) =>
      argv.length > 1
        ? []
        : matching(
            ui.effortOptions.map(([v, l]) => ({ value: v || 'default', help: l })),
            lastArg(argv),
          ),
  },
  {
    name: 'tools',
    args: '[ask|auto|off]',
    help: 'tool mode: ask first, auto-run, or off',
    /** Show or set the tool mode. */
    run({ argv, ui }) {
      if (!argv[0]) {
        return ui.notice(`Tools: ${ui.settings().tools}`)
      }
      if (!isToolsMode(argv[0])) {
        throw new Error('ask, auto or off')
      }
      ui.setTools(argv[0])
      ui.notice(`Tools: ${argv[0]}`)
    },
    /** Complete the mode. */
    complete: ({ argv }) =>
      argv.length > 1
        ? []
        : matching(
            [
              { value: 'ask', help: 'ask before each tool call' },
              { value: 'auto', help: 'run tools without asking' },
              { value: 'off', help: 'no tools' },
            ],
            lastArg(argv),
          ),
  },
  {
    name: 'plugins',
    args: '[on|off <id>]',
    help: 'list the plugins of this chat, or switch one',
    /** List, or switch a plugin on or off for this chat. */
    async run({ argv, ui }) {
      const id = needSession(ui)
      const { plugins, disabled } = await http.sessionPlugins(id)
      if (!argv.length) {
        const rows = plugins.map(
          (p) => `| ${p.enabled ? 'on' : 'off'} | ${p.id} | ${cell(p.tools.join(', '))} |`,
        )
        return ui.show(
          ['| enabled | plugin | tools |', '| :--- | :--- | :--- |', ...rows].join('\n'),
        )
      }
      const [mode, pid] = argv
      if ((mode !== 'on' && mode !== 'off') || !pid) {
        throw new Error('/plugins on|off <id>')
      }
      notRunning(ui)
      if (!plugins.some((p) => p.id === pid)) {
        throw new Error(`no plugin ${pid} in this chat`)
      }
      const off = new Set(disabled)
      mode === 'off' ? off.add(pid) : off.delete(pid)
      await http.setSessionPlugins(id, [...off])
      ui.notice(`${pid} is ${mode} in this chat`)
    },
    /** Complete on/off, then plugin ids that can be switched that way. */
    async complete({ argv, ui }) {
      if (argv.length <= 1) {
        return matching(['on', 'off'], lastArg(argv)).map((v) => ({ ...v, keepOpen: true }))
      }
      const sid = ui.session()
      if (argv.length > 2 || !sid) {
        return []
      }
      const { plugins } = await http.sessionPlugins(sid)
      const want = argv[0] === 'on'
      return matching(
        plugins.filter((p) => p.enabled !== want).map((p) => p.id),
        lastArg(argv),
      )
    },
  },
  {
    name: 'compact',
    args: '[keep]',
    help: 'summarize the older part of the chat now (keep the last N messages)',
    /** Compact the chat. */
    async run({ argv, ui }) {
      const id = needSession(ui)
      notRunning(ui)
      const keep = argv[0] ? Number(argv[0]) : undefined
      if (keep !== undefined && !(Number.isInteger(keep) && keep > 0)) {
        throw new Error('keep must be a positive whole number')
      }
      const r = await http.compact(id, keep)
      ui.notice(
        r.upto !== undefined
          ? `Compacted up to #${r.upto}: context ≈ ${Math.round(r.before / 1000)}k → ` +
              `${Math.round(r.after / 1000)}k tokens (estimate; the stats line updates after the ` +
              `next reply)`
          : `Not compacted: ${r.skipped}`,
      )
    },
  },
  {
    name: 'context',
    help: 'what the model sees, by part (estimate)',
    /** Show the context breakdown. */
    async run({ ui }) {
      const p = await http.contextBreakdown(needSession(ui))
      const rows = Object.entries(p)
        .filter((e): e is [string, number] => typeof e[1] === 'number')
        .map(([k, v]) => `| ${k} | ${k === 'messages' ? v : `≈ ${fmtTok(v)} tokens`} |`)
      ui.show(['| part | size |', '|---|---|', ...rows].join('\n'))
    },
  },
  {
    name: 'cost',
    help: 'tokens and cost of this chat so far',
    /** Show usage and cost. */
    run({ ui }) {
      needSession(ui)
      const s = ui.stats()
      const hit = s.totalIn ? Math.round((100 * s.totalCached) / s.totalIn) : 0
      ui.show(
        [
          '| | |',
          '|---|---|',
          `| replies | ${s.replies} |`,
          `| input | ${fmtTok(s.totalIn)} tokens (${hit}% from cache) |`,
          `| output | ${fmtTok(s.totalOut)} tokens |`,
          `| cost | ${s.unpriced ? '≥ ' : ''}$${s.cost.toFixed(4)} |`,
          ...(s.unpriced ? [`| unpriced | ${s.unpriced} calls (model has no price) |`] : []),
        ].join('\n'),
      )
    },
  },
  {
    name: 'retry',
    help: 'run the agent again where the chat stands',
    /** Wake the agent. */
    run({ ui }) {
      needSession(ui)
      notRunning(ui)
      return ui.retry()
    },
  },
  {
    name: 'regen',
    aliases: ['regenerate'],
    help: 'fork before the last answer and ask again',
    /** Regenerate the last answer. */
    run({ ui }) {
      needSession(ui)
      notRunning(ui)
      return ui.regenerate()
    },
  },
  {
    name: 'stop',
    help: "stop the agent's current run",
    /** Stop the run. */
    run({ ui }) {
      needSession(ui)
      return ui.stop()
    },
  },
  {
    name: 'now',
    args: '<message>',
    help: "stop the agent's current step and send this message right away",
    /** Send with interrupt (a plain message during a run waits for the current step). */
    run({ rest, api }) {
      if (!rest) {
        throw new Error('give a message')
      }
      return api.sendMessage(rest, { interrupt: true })
    },
  },
  {
    name: 'upload',
    help: 'pick files: images go to the model, other files into the sandbox',
    /** Open the file picker. */
    run: ({ ui }) => ui.pickFiles(),
  },
  {
    name: 'approve',
    args: '[--always] [callId|all]',
    help: 'approve the oldest pending tool call (or that one, or all)',
    /** Approve pending calls. */
    run: (ctx) => decideCalls(true, ctx),
    /** Complete pending call ids. */
    complete: (ctx) =>
      ctx.argv[0]?.startsWith('-')
        ? completePending({ ...ctx, argv: ctx.argv.slice(1) })
        : completePending(ctx),
  },
  {
    name: 'deny',
    args: '[callId|all] [reason]',
    help: 'deny the oldest pending tool call (or that one, or all), with an optional reason',
    /** Deny pending calls. */
    run: (ctx) => decideCalls(false, ctx),
    complete: completePending,
  },
]

/** Examples for each built-in, shown by `/help <cmd>` and `/<cmd> --help`. */
const USAGE: Record<string, string> = {
  help: '```\n/help              all commands\n/help schedule     one command, with examples\n/schedule --help   the same\n```',
  new: '```\n/new      a new chat with the same model and settings\n/clear    the same\n```',
  fork: '```\n/fork                 copy this chat up to now, switch to the copy\n/fork try the other way\n```\nThe original chat stays as it is.',
  title: '```\n/title Trainer r1 debugging\n/rename Paper notes\n```',
  archive:
    '```\n/archive\n```\nThe chat moves to Archived in the sidebar; restore it from there. Its scheduled jobs pause.',
  export: '```\n/export        Markdown download\n/export json   JSON (re-importable)\n```',
  model:
    '```\n/model              list the models, current one marked\n/model gpt-5        switch\n/model mini         any unique part of a name\n```',
  effort: '```\n/effort           show\n/effort high\n/effort default\n```',
  tools:
    '```\n/tools        show\n/tools ask    ask before each ACT tool\n/tools auto   run tools without asking\n/tools off    no tools\n```',
  plugins:
    '```\n/plugins                 the plugins of this chat, on or off\n/plugins off sandbox-git\n/plugins on sandbox-git\n```\nNot while the agent runs.',
  compact:
    '```\n/compact      summarize the older part of the chat\n/compact 10   keep the last 10 messages as they are\n```',
  context: '```\n/context\n```\nRough size of each part of what the model sees.',
  cost: '```\n/cost\n```\nReplies, tokens in and out, cache hits, cost.',
  retry: '```\n/retry\n```\nRuns the agent again where the chat stands (after an error or a stop).',
  regen:
    '```\n/regen\n```\nForks the chat before the last answer and asks again; the old answer stays in the original.',
  stop: '```\n/stop\n```',
  now: '```\n/now stop that and check the logs first\n```\nA plain message during a run waits for the current step; /now stops the step and sends at once.',
  upload:
    '```\n/upload\n```\nOpens the file picker: images go to the model, other files into the sandbox.',
  approve:
    '```\n/approve                 the oldest pending tool call\n/approve all\n/approve sched-j-1-3     one call (Tab lists them)\n/approve --always        and do not ask again for that tool\n```',
  deny: '```\n/deny                    the oldest pending tool call\n/deny too risky          with a reason the agent sees\n/deny all\n/deny call_7 not now\n```',
}
const REQUIRES_ARGS = new Set(['title', 'now'])
for (const b of BUILTINS) {
  b.usage = USAGE[b.name]
  b.requiresArgs = REQUIRES_ARGS.has(b.name)
}
