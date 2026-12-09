/**
 * Parse and apply model-written edits: exact search/replace pairs, SEARCH/REPLACE blocks and
 * unified (git-style) diffs. Pure functions on strings with "\n" line endings; nothing here
 * touches the sandbox. Every apply is all-or-nothing and throws a PatchError that tells the model
 * exactly what did not match and where the closest candidate is.
 *
 * Example:
 *   applyEdits('a\nb\n', [{ old_string: 'b', new_string: 'c' }]).text          // 'a\nc\n'
 *   const [f] = parsePatch('--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+z\n')
 *   applyHunks('a\nb\n', f.hunks).text                                          // 'z\nb\n'
 */

export class PatchError extends Error {}

/** One exact replacement (fs_edit, SEARCH/REPLACE). */
export interface Edit {
  old_string: string
  new_string: string
  replace_all?: boolean
}

/** One applied change, for the diff in the tool result. */
export interface Change {
  line: number
  removed: string[]
  added: string[]
}

export interface Applied {
  text: string
  changes: Change[]
  notes: string[]
}

/** A hunk line: `t` is ' ', '-' or '+'. */
export interface HunkLine {
  t: string
  s: string
}

export interface Hunk {
  oldStart: number | null
  lines: HunkLine[]
}

/** One file of a parsed patch. */
export interface PatchFile {
  path: string
  op: 'modify' | 'create' | 'delete'
  hunks?: Hunk[]
  edits?: Edit[]
  /** create from an empty SEARCH block */
  content?: string
}

type Norm = (s: string) => string

/** Normalized forms used for tolerant matching, strictest first. */
const NORMS: Array<[string, Norm]> = [
  ['exact', (s) => s],
  ['trailing whitespace ignored', (s) => s.replace(/\s+$/, '')],
  ['indentation ignored', (s) => s.trim()],
]

/**
 * Similarity of two strings in [0, 1] (shared character bigrams); used only for hints.
 */
function similar(a: string, b: string): number {
  a = a.trim()
  b = b.trim()
  if (!a || !b) {
    return a === b ? 1 : 0
  }
  /** Count of each character bigram in s. */
  const grams = (s: string) => {
    const m = new Map<string, number>()
    for (let i = 0; i < s.length - 1; i++) {
      const g = s.slice(i, i + 2)
      m.set(g, (m.get(g) || 0) + 1)
    }
    return m
  }
  const ga = grams(a)
  const gb = grams(b)
  let common = 0
  for (const [g, n] of ga) {
    common += Math.min(n, gb.get(g) || 0)
  }
  return (2 * common) / Math.max(1, a.length - 1 + b.length - 1)
}

/**
 * A hint naming the file line most similar to the first non-empty line of `block`.
 */
function closest(lines: string[], block: string[]): string {
  const probe = block.find((l) => l.trim()) || ''
  let best = -1
  let score = 0
  lines.forEach((l, i) => {
    const s = similar(l, probe)
    if (s > score) {
      score = s
      best = i
    }
  })
  return best >= 0 && score > 0.5
    ? ` Closest line is ${best + 1}: ${JSON.stringify((lines[best] as string).slice(0, 200))}.`
    : ''
}

/**
 * Start indices where `block` occurs in `lines` (compared after `norm`).
 */
function occurrences(lines: string[], block: string[], norm: Norm): number[] {
  const out: number[] = []
  const b = block.map(norm)
  for (let i = 0; i + b.length <= lines.length; i++) {
    let ok = true
    for (let j = 0; j < b.length; j++) {
      if (norm(lines[i + j] as string) !== b[j]) {
        ok = false
        break
      }
    }
    if (ok) {
      out.push(i)
    }
  }
  return out
}

/**
 * Re-indent `added` lines by the indentation difference between the matched file line and the
 * line the model wrote (used only when matching ignored indentation).
 */
function reindent(added: string[], fileLine: string, modelLine: string): string[] {
  const ind = (s: string) => (s.match(/^\s*/) as RegExpMatchArray)[0]
  const want = ind(fileLine)
  const had = ind(modelLine)
  if (want === had) {
    return added
  }
  return added.map((l) => {
    if (!l.trim()) {
      return l
    }
    return l.startsWith(had) ? want + l.slice(had.length) : want + l.trimStart()
  })
}

/**
 * Apply exact string replacements, in order, all or nothing.
 *
 * Each edit is `{old_string, new_string, replace_all?}`. `old_string` must occur exactly once
 * (unless replace_all). When it does not occur verbatim but its lines match uniquely after
 * ignoring trailing whitespace or indentation, that match is used (and reported in `notes`).
 *
 * @throws {PatchError}
 */
export function applyEdits(text: string, edits: Edit[]): Applied {
  const changes: Change[] = []
  const notes: string[] = []
  edits.forEach((e, n) => {
    const tag = edits.length > 1 ? `edit ${n + 1}: ` : ''
    const oldS = String(e.old_string ?? '')
    const newS = String(e.new_string ?? '')
    if (!oldS) {
      throw new PatchError(
        `${tag}old_string is empty; use fs_write to create or replace a whole file`,
      )
    }
    if (oldS === newS) {
      throw new PatchError(`${tag}old_string and new_string are identical`)
    }
    const hits: number[] = []
    for (let i = text.indexOf(oldS); i !== -1; i = text.indexOf(oldS, i + oldS.length)) {
      hits.push(i)
    }
    if (hits.length > 1 && !e.replace_all) {
      const lines = hits.map((i) => text.slice(0, i).split('\n').length)
      throw new PatchError(
        `${tag}old_string occurs ${hits.length} times (lines ${lines.join(', ')}); add surrounding lines to make it unique, or set replace_all`,
      )
    }
    if (hits.length) {
      for (const i of hits.reverse()) {
        // report whole lines, so the diff in the tool result reads like a normal diff
        const from = text.lastIndexOf('\n', i - 1) + 1
        let to = text.indexOf('\n', i + oldS.length)
        to = to === -1 ? text.length : to
        const line = text.slice(0, i).split('\n').length
        const removed = text.slice(from, to).split('\n')
        text = text.slice(0, i) + newS + text.slice(i + oldS.length)
        const added = text.slice(from, to + newS.length - oldS.length).split('\n')
        changes.push({ line, removed, added })
      }
      return
    }
    // tolerant, line-based fallback
    const lines = text.split('\n')
    const block = oldS.replace(/\n$/, '').split('\n')
    for (const [label, norm] of NORMS.slice(1)) {
      const at = occurrences(lines, block, norm)
      if (at.length === 1) {
        const i = at[0] as number
        let added = newS.replace(/\n$/, '').split('\n')
        if (label === 'indentation ignored') {
          // line j of the replacement takes the indentation fix of old line j (or the last one)
          added = added.map((l, j) => {
            const ref = Math.min(j, block.length - 1)
            return reindent([l], lines[i + ref] as string, block[ref] as string)[0] as string
          })
        }
        changes.push({ line: i + 1, removed: lines.slice(i, i + block.length), added })
        lines.splice(i, block.length, ...added)
        text = lines.join('\n')
        notes.push(`${tag}matched at line ${i + 1} with ${label}`)
        return
      }
      if (at.length > 1) {
        throw new PatchError(
          `${tag}old_string not found verbatim; with ${label} it matches ${at.length} places (lines ${at.map((x) => x + 1).join(', ')}). Copy the text exactly from fs_read.`,
        )
      }
    }
    throw new PatchError(
      `${tag}old_string not found.${closest(lines, block)} Re-read the file and copy the text exactly.`,
    )
  })
  return { text, changes: changes.sort((a, b) => a.line - b.line), notes }
}

/**
 * Apply unified-diff hunks to a file, in order, all or nothing.
 *
 * Line numbers in hunk headers are only hints (models get them wrong): each hunk's context and
 * removed lines must match the file (exactly, else ignoring trailing whitespace, else indentation);
 * among several matches the one nearest the hinted line wins; with no hint it must be unique.
 *
 * @throws {PatchError}
 */
export function applyHunks(text: string, hunks: Hunk[]): Applied {
  const lines = text.split('\n')
  const trailingNewline = text.endsWith('\n')
  if (trailingNewline) {
    lines.pop()
  }
  const changes: Change[] = []
  const notes: string[] = []
  let floor = 0 // hunks apply top to bottom; a hunk may not start before the previous one ended
  let shift = 0 // lines added minus removed so far (to move later hints)
  hunks.forEach((h, n) => {
    const oldBlock = h.lines.filter((l) => l.t !== '+').map((l) => l.s)
    const newBlock = h.lines.filter((l) => l.t !== '-').map((l) => l.s)
    const tag = `hunk ${n + 1}${h.oldStart ? ` (@@ -${h.oldStart})` : ''}`
    let start = -1
    let label = 'exact'
    if (!oldBlock.length) {
      // pure insertion: at the hinted line (or the end)
      start =
        h.oldStart == null ? lines.length : Math.min(lines.length, Math.max(0, h.oldStart + shift))
    }
    for (const [lab, norm] of oldBlock.length ? NORMS : []) {
      const at = occurrences(lines, oldBlock, norm).filter((i) => i >= floor)
      if (!at.length) {
        continue
      }
      if (h.oldStart == null) {
        if (at.length > 1) {
          throw new PatchError(
            `${tag}: its context matches ${at.length} places (lines ${at.map((x) => x + 1).join(', ')}); add a line number to the @@ header or more context`,
          )
        }
        start = at[0] as number
      } else {
        const want = h.oldStart - 1 + shift
        start = at.reduce((a, b) => (Math.abs(b - want) < Math.abs(a - want) ? b : a))
      }
      label = lab
      break
    }
    if (start < 0) {
      const first = h.lines.find((l) => l.t !== '+')
      throw new PatchError(
        `${tag}: context/removed lines not found${floor ? ` after line ${floor}` : ''}. Expected to find ${JSON.stringify((first?.s || '').slice(0, 200))}.${closest(lines, oldBlock)} Re-read the file (fs_read) and regenerate this hunk.`,
      )
    }
    if (label !== 'exact') {
      notes.push(`${tag} matched at line ${start + 1} with ${label}`)
    }
    let added = newBlock
    if (label === 'indentation ignored') {
      // keep the file's own context lines; re-indent only what the model added
      // + lines take the indentation fix of the nearest old line before them (else the first one)
      added = []
      let k = 0
      for (const l of h.lines) {
        if (l.t === ' ') {
          added.push(lines[start + k] as string)
          k++
        } else if (l.t === '-') {
          k++
        } else {
          const ref = Math.max(0, Math.min(k, oldBlock.length) - 1)
          added.push(
            reindent([l.s], lines[start + ref] as string, oldBlock[ref] as string)[0] as string,
          )
        }
      }
    }
    changes.push({ line: start + 1, removed: lines.slice(start, start + oldBlock.length), added })
    lines.splice(start, oldBlock.length, ...added)
    floor = start + added.length
    shift += added.length - oldBlock.length
  })
  let out = lines.join('\n')
  if (trailingNewline || (!text && lines.length)) {
    out += '\n'
  }
  return { text: out, changes, notes }
}

/**
 * Strip a/ b/ prefixes git adds; keep the path otherwise.
 */
function diffPath(raw: string): string | null {
  let p = raw.replace(/\t.*$/, '').trim()
  if (p === '/dev/null') {
    return null
  }
  if (p.startsWith('"') && p.endsWith('"')) {
    p = String(JSON.parse(p))
  }
  return p.replace(/^[ab]\//, '')
}

/**
 * Is line `i` a hunk body line (not a file header)? Used to keep blank context lines whose leading
 * space an editor or the model stripped.
 */
function isHunkLine(lines: string[], i: number): boolean {
  const l = lines[i]
  if (l === undefined) {
    return false
  }
  if (l === '') {
    return isHunkLine(lines, i + 1)
  }
  return /^[ +-]/.test(l) && !(l.startsWith('--- ') && lines[i + 1]?.startsWith('+++ '))
}

/**
 * Parse a unified diff (one or many files) or SEARCH/REPLACE blocks.
 *
 * Unified: `--- a/path` / `+++ b/path` headers (`/dev/null` creates or deletes), `@@` hunks
 * (numbers optional: `@@ @@` is allowed), `diff --git`/`index` lines ignored.
 * SEARCH/REPLACE: a line with the path, then
 * `<<<<<<< SEARCH` / old lines / `=======` / new lines / `>>>>>>> REPLACE` (repeatable).
 * An empty SEARCH creates the file.
 *
 * @throws {PatchError} on malformed input
 */
export function parsePatch(patch: unknown): PatchFile[] {
  const text = String(patch ?? '').replace(/\r\n/g, '\n')
  if (/^<{5,9} SEARCH\s*$/m.test(text)) {
    return parseBlocks(text)
  }
  const lines = text.split('\n')
  const files: Array<PatchFile & { hunks: Hunk[] }> = []
  let f: (PatchFile & { hunks: Hunk[] }) | null = null
  let h: Hunk | null = null
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i] as string
    const next = lines[i + 1]
    if (l.startsWith('--- ') && next?.startsWith('+++ ')) {
      const from = diffPath(l.slice(4))
      const to = diffPath(next.slice(4))
      if (from === null && to === null) {
        throw new PatchError(`line ${i + 1}: both sides are /dev/null`)
      }
      f = {
        path: (to ?? from) as string,
        op: from === null ? 'create' : to === null ? 'delete' : 'modify',
        hunks: [],
      }
      if (from && to && from !== to) {
        throw new PatchError(`line ${i + 1}: renames are not supported in a patch; use fs_move`)
      }
      files.push(f)
      h = null
      i++
    } else if (l.startsWith('@@')) {
      if (!f) {
        throw new PatchError(`line ${i + 1}: hunk before any ---/+++ file header`)
      }
      const m = l.match(/^@@+ -(\d+)/)
      h = { oldStart: m ? Number(m[1]) : null, lines: [] }
      f.hunks.push(h)
    } else if (h && /^[ +-]/.test(l)) {
      h.lines.push({ t: l.charAt(0), s: l.slice(1) })
    } else if (h && l === '' && isHunkLine(lines, i + 1)) {
      h.lines.push({ t: ' ', s: '' }) // an empty context line whose leading space was stripped
    } else if (l.startsWith('\\')) {
      // "\ No newline at end of file": the file's own ending is kept
    } else if (
      /^(diff |index |similarity |new file mode|deleted file mode|old mode|new mode)/.test(l) ||
      !l.trim()
    ) {
      h = l.trim() ? null : h
    } else if (h || f) {
      throw new PatchError(
        `line ${i + 1}: unexpected ${JSON.stringify(l.slice(0, 80))} (hunk lines must start with " ", "-" or "+")`,
      )
    }
  }
  if (!files.length) {
    throw new PatchError(
      'no file headers found: a unified diff needs "--- a/path" and "+++ b/path" lines, or use SEARCH/REPLACE blocks',
    )
  }
  for (const file of files) {
    if (file.op !== 'delete' && !file.hunks.length) {
      throw new PatchError(`${file.path}: no hunks`)
    }
    if (file.op === 'create' && file.hunks.some((x) => x.lines.some((y) => y.t !== '+'))) {
      throw new PatchError(`${file.path}: a new file's hunk may only contain "+" lines`)
    }
  }
  return files
}

/**
 * Parse SEARCH/REPLACE blocks (see parsePatch).
 */
function parseBlocks(text: string): PatchFile[] {
  const lines = text.split('\n')
  const byPath = new Map<string, PatchFile & { edits: Edit[] }>()
  let last: string | null = null
  for (let i = 0; i < lines.length; i++) {
    if (!/^<{5,9} SEARCH\s*$/.test(lines[i] as string)) {
      continue
    }
    let p: string | null = null
    for (let j = i - 1; j >= 0; j--) {
      const c = (lines[j] as string).trim().replace(/^```\w*$/, '')
      if (c) {
        p = c.replace(/^[#*`\s]+|[*`:\s]+$/g, '')
        break
      }
    }
    if (!p || /^>{5,9} REPLACE/.test(p)) {
      p = last
    }
    if (!p) {
      throw new PatchError(`line ${i + 1}: SEARCH block without a file path on the line before it`)
    }
    const sep = lines.findIndex((l, k) => k > i && /^={5,9}\s*$/.test(l))
    const end = lines.findIndex((l, k) => k > sep && /^>{5,9} REPLACE\s*$/.test(l))
    if (sep < 0 || end < 0) {
      throw new PatchError(
        `line ${i + 1}: SEARCH block for ${p} is missing "=======" or ">>>>>>> REPLACE"`,
      )
    }
    const search = lines.slice(i + 1, sep).join('\n')
    const replace = lines.slice(sep + 1, end).join('\n')
    if (!byPath.has(p)) {
      byPath.set(p, { path: p, op: 'modify', edits: [] })
    }
    const f = byPath.get(p) as PatchFile & { edits: Edit[] }
    if (!search.trim()) {
      if (f.edits.length) {
        throw new PatchError(`${p}: an empty SEARCH (create) must be the file's only block`)
      }
      f.op = 'create'
      f.content = replace ? replace + '\n' : ''
    } else {
      if (f.op === 'create') {
        throw new PatchError(`${p}: an empty SEARCH (create) must be the file's only block`)
      }
      f.edits.push({ old_string: search, new_string: replace })
    }
    last = p
    i = end
  }
  return [...byPath.values()]
}

/**
 * New file content for a create, from its parsed form.
 */
export function createdContent(f: PatchFile): string {
  if (f.content !== undefined) {
    return f.content
  }
  const body = (f.hunks || []).flatMap((h) => h.lines.map((l) => l.s))
  return body.length ? body.join('\n') + '\n' : ''
}

/**
 * A compact diff of applied changes for the tool result (the model checks its own edit).
 */
export function renderChanges(path: string, changes: Change[], maxLines = 80): string {
  const out = [`--- ${path}`]
  for (const c of changes) {
    out.push(`@@ line ${c.line} @@`)
    for (const l of c.removed) {
      out.push('-' + l)
    }
    for (const l of c.added) {
      out.push('+' + l)
    }
  }
  if (out.length > maxLines) {
    const more = out.length - maxLines
    return out.slice(0, maxLines).join('\n') + `\n… ${more} more diff lines`
  }
  return out.join('\n')
}
