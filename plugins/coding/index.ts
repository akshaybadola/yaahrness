/**
 * coding: working rules and modes for the coding agent in the sandbox.
 *
 * Adds a core block (always, before the tool catalogue) and one block per playbook (shown only
 * while the chat's mode names it). The modes themselves are the manifest's suggestions; the
 * agent-loop `focus` setting names this plugin to switch its mechanics on. The texts are the
 * shipped ones, or the sections of `<data folder>/context.md` when `overrides` is on.
 *
 * Example (plugins.config.coding):
 *   { notesFile: '/work/NOTES.md', overrides: true }
 */
import fs from 'node:fs'
import path from 'node:path'
import type { PluginApi } from '../../sdk/types.ts'
import { parseOverrides } from './overrides.ts'
import type { Overrides } from './overrides.ts'
import { presence } from './presence.ts'
import { NOTES, PLAYBOOKS, SHIPPED, fill } from './text.ts'

export default {
  /** Register the core block and the playbook blocks. */
  setup(k: PluginApi) {
    let cached: { mtime: number; over: Overrides } | null = null
    let reported = ''

    /** The overrides in <data folder>/context.md (none when off, missing or unreadable). */
    const overrides = (): Overrides => {
      const none: Overrides = { playbooks: {}, problems: [] }
      if (!k.config?.overrides) {
        return none
      }
      const file = path.join(k.dataDir, 'context.md')
      try {
        const mtime = fs.statSync(file).mtimeMs
        if (cached?.mtime !== mtime) {
          cached = { mtime, over: parseOverrides(fs.readFileSync(file, 'utf8')) }
          const key = cached.over.problems.join('\n')
          if (key && key !== reported) {
            k.logger.warn(`context.md: ${cached.over.problems.join('; ')}`)
          }
          reported = key
        }
        return cached.over
      } catch {
        return none
      }
    }

    /** The notes file named in the rules. */
    const notes = () => String(k.config?.notesFile || NOTES)

    k.context.add({
      id: 'coding',
      order: 5,
      requiresTools: true,
      /** The core rules with the presence line of the run being prepared. */
      system: (session: string) => {
        const over = overrides()
        const here =
          presence(k.log.readAll(session)) === 'attended'
            ? (over.attended ?? SHIPPED.attended)
            : (over.unattended ?? SHIPPED.unattended)
        return fill(over.general ?? SHIPPED.core, { notes: notes(), presence: here })
      },
    })
    for (const id of PLAYBOOKS) {
      k.context.add({
        id: `coding-${id}`,
        order: 6,
        requiresTools: true,
        playbook: id,
        /** The playbook text; the block is shown only while the chat's mode names it. */
        system: () =>
          `## playbook: ${id}\n` +
          fill(overrides().playbooks[id] ?? SHIPPED.playbooks[id], { notes: notes() }),
      })
    }
  },
}
