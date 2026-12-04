/**
 * Slash commands in the composer: parse `/name args`, look the name up, run it, and complete
 * names and arguments for the `/` popup. No React here, so it runs in node tests.
 *
 * Commands come from two places: the built-ins (builtins.js) and `ui.command` contributions
 * (docs/UI_CONTRACT.md). Built-ins win a name clash; a plugin command always stays reachable as
 * `/plugin:name`. `//text` sends `/text` as a plain message.
 *
 * Example:
 *   const commands = buildRegistry(BUILTINS, contributed)
 *   const hit = resolve('/model gpt-5 ', commands)   // {cmd, name: 'model', argv: ['gpt-5'], rest: 'gpt-5'}
 *   if (hit?.cmd) await run(hit, { api, ui })
 *   await complete('/mo', commands, { api, ui })     // [{value: '/model ', help, keepOpen: true}]
 */

const NAME = /^[a-z][\w-]*$/

/**
 * Split an argument string like a shell does: whitespace separates, '…' and "…" group, a backslash
 * escapes the next character. No globbing, no variables.
 *
 * @param {string} s
 * @returns {string[]}
 */
export function shellSplit(s) {
  const out = []
  let cur = ''
  let quote = ''
  let started = false
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (ch === '\\' && quote !== "'" && i + 1 < s.length) {
      cur += s[++i]
      started = true
    } else if (quote) {
      if (ch === quote) {
        quote = ''
      } else {
        cur += ch
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch
      started = true
    } else if (/\s/.test(ch)) {
      if (started) {
        out.push(cur)
      }
      cur = ''
      started = false
    } else {
      cur += ch
      started = true
    }
  }
  if (started) {
    out.push(cur)
  }
  return out
}

/**
 * Parse composer text as a command.
 *
 * @param {string} text
 * @returns {{name: string, argv: string[], rest: string} | null}  null: not a command (plain text,
 *   `//escaped`, or a `/` that is not followed by a name)
 */
export function parse(text) {
  const t = text.replace(/^\s+/, '')
  if (!t.startsWith('/') || t.startsWith('//')) {
    return null
  }
  const m = /^\/([a-z][\w-]*(?::[a-z][\w-]*)?)(?:\s+([\s\S]*))?$/i.exec(t.replace(/\s+$/, ''))
  if (!m) {
    return null
  }
  const rest = m[2] ?? ''
  return { name: m[1].toLowerCase(), argv: shellSplit(rest), rest }
}

/** `//text` → `/text` (the escape for a message that starts with a slash). */
export const unescape = (text) => text.replace(/^(\s*)\/\//, '$1/')

/**
 * Build the name → command table.
 *
 * @param {object[]} builtins  `{name, aliases?, args?, help?, run, complete?}`
 * @param {{plugin: string, data: object, mod: object}[]} contributed  loaded `ui.command`
 *   contributions (`mod` exports `run` and optionally `complete`)
 * @returns {Record<string, object>}  every key a command answers to; values carry `name`,
 *   `plugin` (null for built-ins), `args`, `help`, `run`, `complete`, `primary` (the key /help lists)
 */
export function buildRegistry(builtins, contributed = []) {
  const table = {}
  for (const b of builtins) {
    const cmd = { ...b, plugin: null, primary: b.name }
    for (const n of [b.name, ...(b.aliases || [])]) {
      table[n] = cmd
    }
  }
  for (const c of contributed) {
    const d = c.data || {}
    if (!NAME.test(d.name || '') || typeof c.mod?.run !== 'function') {
      continue
    }
    const names = [d.name, ...(d.aliases || []).filter((a) => NAME.test(a))]
    const cmd = {
      name: d.name,
      aliases: names.slice(1),
      args: d.args,
      help: d.help,
      usage: typeof d.usage === 'string' ? d.usage : undefined,
      requiresArgs: !!d.requiresArgs,
      plugin: c.plugin,
      primary: table[d.name] ? `${c.plugin}:${d.name}` : d.name,
      run: (ctx) => c.mod.run(ctx),
      complete: c.mod.complete ? (ctx) => c.mod.complete(ctx) : undefined,
    }
    for (const n of names) {
      table[`${c.plugin}:${n}`] = cmd
      table[n] ??= cmd // first come keeps the short name; built-ins were added first
    }
  }
  return table
}

/**
 * Look composer text up.
 *
 * @param {string} text
 * @param {Record<string, object>} commands
 * @returns {null | {cmd: object|null, name: string, argv: string[], rest: string}}  null: not a
 *   command; `cmd: null`: looks like one but no such command
 */
export function resolve(text, commands) {
  const p = parse(text)
  return p ? { ...p, cmd: commands[p.name] ?? null } : null
}

/**
 * Run a resolved command. `run` is called before any await, so commands that need a user gesture
 * (a file picker, the clipboard) still have it.
 *
 * @param {{cmd: object, name: string, argv: string[], rest: string}} hit
 * @param {{api: object, ui: object}} ctx
 * @returns {Promise<void>}  never rejects; failures go to `ui.notice`
 */
export async function run(hit, { api, ui }) {
  // `/cmd --help`, `-h` or `?`: the command's own help, never its run
  // no arguments to a command that needs some: its help instead of an error
  if (
    (hit.argv.length === 1 && HELP_ARGS.has(hit.argv[0])) ||
    (hit.cmd.requiresArgs && !hit.argv.length)
  ) {
    ui.show(helpText(hit.cmd), { title: `Help: /${hit.cmd.primary}` })
    return
  }
  if (hit.cmd.plugin && ui.pluginOff?.(hit.cmd.plugin)) {
    ui.notice(`/${hit.name}: ${hit.cmd.plugin} is switched off in this chat`)
    return
  }
  try {
    await hit.cmd.run({ argv: hit.argv, rest: hit.rest, api, ui })
  } catch (e) {
    ui.notice(`/${hit.name}: ${e?.message || e}`)
  }
}

const HELP_ARGS = new Set(['--help', '-h', '?'])

/**
 * A command's help as markdown: the usage line, what it does, aliases, its `usage` text (examples)
 * and the plugin it comes from. Shown by `/help <cmd>` and `/<cmd> --help`.
 *
 * @param {object} cmd
 * @returns {string}
 */
export function helpText(cmd) {
  const also = (cmd.aliases || []).map((a) => `\`/${a}\``).join(', ')
  return [
    `**\`/${cmd.primary}${cmd.args ? ` ${cmd.args}` : ''}\`**${cmd.help ? `: ${cmd.help}` : ''}`,
    cmd.usage || '',
    also ? `Also: ${also}` : '',
    cmd.plugin ? `From the ${cmd.plugin} plugin.` : '',
  ]
    .filter(Boolean)
    .join('\n\n')
}

/** One entry per command (aliases folded), in /help order: built-ins first, then plugins. */
export function listCommands(commands) {
  const seen = new Set()
  const out = []
  for (const cmd of Object.values(commands)) {
    if (!seen.has(cmd)) {
      seen.add(cmd)
      out.push(cmd)
    }
  }
  return out.sort((a, b) => !!a.plugin - !!b.plugin || a.primary.localeCompare(b.primary))
}

/**
 * Suggestions for the `/` popup.
 *
 * While the name is typed: matching commands (prefix first, then substring), each value the full
 * `/name ` to put in the box. After the name: the command's `complete({argv, rest, api, ui})`;
 * its values replace the last argument (`value` is the argument, not the whole line).
 *
 * @param {string} text  what is in the box
 * @param {Record<string, object>} commands
 * @param {{api: object, ui: object}} ctx
 * @returns {Promise<{value: string, label?: string, help?: string, keepOpen?: boolean}[]>}
 */
export async function complete(text, commands, ctx) {
  const t = text.replace(/^\s+/, '')
  if (!t.startsWith('/') || t.startsWith('//') || t.includes('\n')) {
    return []
  }
  const m = /^\/(\S*)$/.exec(t)
  if (m) {
    const q = m[1].toLowerCase()
    const names = Object.keys(commands).filter((n) => n.includes(q))
    names.sort((a, b) => !a.startsWith(q) - !b.startsWith(q) || a.length - b.length)
    const seen = new Set()
    const out = []
    for (const n of names) {
      const cmd = commands[n]
      // `plugin:name` only when typed with a colon or when the short name belongs to another command
      const short = n.includes(':') ? n.split(':')[1] : null
      if (short && !q.includes(':') && commands[short] === cmd) {
        continue
      }
      // one row per command unless the typed text only matches an alias
      if (seen.has(cmd) && !n.startsWith(q)) {
        continue
      }
      seen.add(cmd)
      out.push({
        value: `/${n} `,
        label: `/${n}${cmd.args ? ` ${cmd.args}` : ''}`,
        help: cmd.help ? `${cmd.help}${cmd.plugin ? ` (${cmd.plugin})` : ''}` : cmd.plugin || '',
        keepOpen: !!cmd.args,
      })
    }
    return out.slice(0, 50)
  }
  const hit = resolve(t, commands)
  if (!hit?.cmd?.complete) {
    return []
  }
  // a trailing space means a new, empty argument is being typed
  const argv = /\s$/.test(t) ? [...hit.argv, ''] : hit.argv
  try {
    const r = await hit.cmd.complete({ argv, rest: hit.rest, ...ctx })
    return (Array.isArray(r) ? r : []).map((x) => (typeof x === 'string' ? { value: x } : x))
  } catch {
    return []
  }
}

/**
 * Put a chosen argument suggestion into the box: replace the argument being typed.
 *
 * @param {string} text  current box text
 * @param {string} value  the suggestion
 * @param {boolean} [keepOpen]  another argument follows: add a space after the value
 * @returns {string}
 */
export function applyArg(text, value, keepOpen = false) {
  const head = /\s$/.test(text) ? text : text.replace(/\S+$/, '')
  const v = /\s/.test(value) ? JSON.stringify(value) : value
  return `${head}${v}${keepOpen ? ' ' : ''}`
}

/** Start of a word or name to filter suggestions by (the last argument, '' after a space). */
export const lastArg = (argv) => (argv.length ? argv[argv.length - 1] : '')

/**
 * Filter a list of values by the argument being typed (prefix match, case-insensitive).
 *
 * @param {string[] | {value: string}[]} values
 * @param {string} typed
 * @returns {{value: string, help?: string}[]}
 */
export function matching(values, typed) {
  const q = (typed || '').toLowerCase()
  return values
    .map((v) => (typeof v === 'string' ? { value: v } : v))
    .filter((v) => v.value.toLowerCase().startsWith(q))
}
