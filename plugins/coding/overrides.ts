/**
 * The `context.md` override file: replaces shipped texts, one section per text. Plain line-based
 * parsing (no patterns built from the file), each section cut to a size limit.
 *
 * Format:
 *   ## general              the core rules ({presence} and {notes} are filled in)
 *   ## attended             the presence line while the user is present
 *   ## unattended          the presence line of an unattended run
 *   ## playbook: orient     the playbook of mode `orient` (any of the coding playbooks)
 *
 * Example:
 *   parseOverrides('## playbook: work\nJust do it.').playbooks   // { work: 'Just do it.' }
 */
import { MAX_PLAYBOOK_CHARS } from '../../kernel/toolsets.ts'
import { PLAYBOOKS } from './text.ts'

/** What a context.md holds. */
export interface Overrides {
  general?: string
  attended?: string
  unattended?: string
  playbooks: Record<string, string>
  /** what was wrong with the file (logged by the plugin) */
  problems: string[]
}

/**
 * The sections of a context.md. A section runs from its `## ` line to the next `## ` line; text
 * before the first one is ignored; an unknown or repeated section is reported and skipped.
 *
 * Example: parseOverrides('## general\nRules.').general   // 'Rules.'
 */
export function parseOverrides(text: string): Overrides {
  const out: Overrides = { playbooks: {}, problems: [] }
  let name: string | null = null
  let body: string[] = []
  /** Store the finished section. */
  const flush = () => {
    if (name === null) {
      return
    }
    const value = body.join('\n').trim()
    if (value.length > MAX_PLAYBOOK_CHARS) {
      out.problems.push(`section "${name}" is longer than ${MAX_PLAYBOOK_CHARS} characters: cut`)
    }
    const cut = value.slice(0, MAX_PLAYBOOK_CHARS)
    const pb = name.startsWith('playbook: ') ? name.slice('playbook: '.length).trim() : ''
    if (name === 'general' || name === 'attended' || name === 'unattended') {
      if (out[name] !== undefined) {
        out.problems.push(`section "${name}" appears twice: the first one is used`)
      } else if (cut) {
        out[name] = cut
      }
    } else if ((PLAYBOOKS as readonly string[]).includes(pb)) {
      if (pb in out.playbooks) {
        out.problems.push(`section "${name}" appears twice: the first one is used`)
      } else if (cut) {
        out.playbooks[pb] = cut
      }
    } else {
      out.problems.push(`unknown section "${name}" is ignored`)
    }
  }
  for (const line of String(text ?? '').split('\n')) {
    if (line.startsWith('## ')) {
      flush()
      name = line.slice(3).trim()
      body = []
    } else if (name !== null) {
      body.push(line.trimEnd())
    }
  }
  flush()
  return out
}
