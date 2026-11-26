/**
 * Browser module contributed to tool cards (`ui.toolcard`) of the sandbox-files write tools: a
 * unified diff per changed file, built from the `sandbox-files.change` events of the call (before
 * and after content are blobs). No dependencies: a line LCS with common prefix/suffix trimmed.
 *
 * Example (what the user sees):
 *   src/a.py  +3 −1
 *   @@ -10,4 +10,6 @@
 *    def f():
 *   -    return 1
 *   +    x = 2
 *   +    return x
 */

const CONTEXT = 3
const MAX_CELLS = 4e6 // LCS table limit (lines before × lines after, after trimming)

/**
 * Line diff as a list of ops: [' ', line] | ['-', line] | ['+', line].
 *
 * @param {string[]} a
 * @param {string[]} b
 * @returns {Array<[string, string]>|null} null when the files are too large to diff here
 */
export function diffLines(a, b) {
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) {
    start += 1
  }
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1
    endB -= 1
  }
  const x = a.slice(start, endA)
  const y = b.slice(start, endB)
  if (x.length * y.length > MAX_CELLS) {
    return null
  }
  // lcs[i][j] = LCS length of x[i..] and y[j..]
  const w = y.length + 1
  const lcs = new Uint32Array((x.length + 1) * w)
  for (let i = x.length - 1; i >= 0; i -= 1) {
    for (let j = y.length - 1; j >= 0; j -= 1) {
      lcs[i * w + j] =
        x[i] === y[j]
          ? lcs[(i + 1) * w + j + 1] + 1
          : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1])
    }
  }
  const ops = a.slice(0, start).map((l) => [' ', l])
  let i = 0
  let j = 0
  while (i < x.length || j < y.length) {
    if (i < x.length && j < y.length && x[i] === y[j]) {
      ops.push([' ', x[i]])
      i += 1
      j += 1
    } else if (i < x.length && (j >= y.length || lcs[(i + 1) * w + j] >= lcs[i * w + j + 1])) {
      ops.push(['-', x[i]]) // deletions before insertions, as diff(1) prints them
      i += 1
    } else {
      ops.push(['+', y[j]])
      j += 1
    }
  }
  return ops.concat(a.slice(endA).map((l) => [' ', l]))
}

/**
 * Lines of a file's text (null = absent; a final newline does not start an empty line).
 *
 * @param {string|null} text
 * @returns {string[]}
 */
export function lines(text) {
  if (text === null || text === '') {
    return []
  }
  const l = text.split('\n')
  return text.endsWith('\n') ? l.slice(0, -1) : l
}

/**
 * Group ops into hunks with CONTEXT lines around each change.
 *
 * @param {Array<[string, string]>} ops
 * @returns {{header: string, lines: Array<[string, string]>}[]}
 */
export function hunks(ops) {
  const out = []
  let cur = null
  let lineA = 1
  let lineB = 1
  let lastChange = -Infinity
  for (let k = 0; k < ops.length; k += 1) {
    const [op] = ops[k]
    const near = ops.slice(k, k + CONTEXT + 1).some(([o]) => o !== ' ')
    if (op !== ' ' || near || k - lastChange <= CONTEXT) {
      if (!cur) {
        cur = { a: lineA, b: lineB, na: 0, nb: 0, lines: [] }
        out.push(cur)
      }
      cur.lines.push(ops[k])
      if (op !== '+') {
        cur.na += 1
      }
      if (op !== '-') {
        cur.nb += 1
      }
      if (op !== ' ') {
        lastChange = k
      }
    } else {
      cur = null
    }
    if (op !== '+') {
      lineA += 1
    }
    if (op !== '-') {
      lineB += 1
    }
  }
  return out.map((h) => ({ header: `@@ -${h.a},${h.na} +${h.b},${h.nb} @@`, lines: h.lines }))
}

/**
 * @param {HTMLElement} host
 * @param {{call: object, related?: object[], api: object}} ctx
 * @returns {{update: Function, destroy: Function}}
 */
export function mount(host, ctx) {
  const root = document.createElement('details')
  root.className = 'pdiff'
  root.open = true
  host.appendChild(root)
  let shown = ''
  const cache = new Map() // sha -> text

  /** Text of a blob (null = file absent). */
  async function text(sha) {
    if (!sha) {
      return null
    }
    if (!cache.has(sha)) {
      const res = await fetch(ctx.api.url(`/api/blobs/${sha}`))
      cache.set(sha, res.ok ? await res.text() : '')
    }
    return cache.get(sha)
  }

  /** Draw the diffs of the call's changes. */
  async function render(c) {
    const changes = (c.related || []).filter((e) => e.kind === 'sandbox-files.change')
    const key = changes.map((e) => e.seq).join(',')
    if (key === shown) {
      return
    }
    shown = key
    root.replaceChildren()
    if (!changes.length) {
      root.hidden = true
      return
    }
    root.hidden = false
    const summary = document.createElement('summary')
    summary.textContent = `Diff · ${changes.length} file${changes.length > 1 ? 's' : ''}`
    root.appendChild(summary)
    for (const e of changes) {
      const { path, before, after } = e.payload
      const [a, b] = await Promise.all([text(before), text(after)])
      const ops = diffLines(lines(a), lines(b))
      const file = document.createElement('div')
      file.className = 'pdiff-file'
      const head = document.createElement('div')
      head.className = 'pdiff-head'
      const added = ops ? ops.filter(([o]) => o === '+').length : 0
      const removed = ops ? ops.filter(([o]) => o === '-').length : 0
      const what = a === null ? ' (new)' : b === null ? ' (deleted)' : ''
      head.textContent = `${path}${what}  +${added} −${removed}`
      file.appendChild(head)
      const pre = document.createElement('pre')
      pre.className = 'pdiff-body'
      if (!ops) {
        pre.textContent = 'File too large to diff here.'
      } else {
        for (const h of hunks(ops)) {
          const hh = document.createElement('span')
          hh.className = 'pdiff-hunk'
          hh.textContent = `${h.header}\n`
          pre.appendChild(hh)
          for (const [op, line] of h.lines) {
            const l = document.createElement('span')
            l.className = op === '+' ? 'pdiff-add' : op === '-' ? 'pdiff-del' : 'pdiff-ctx'
            l.textContent = `${op}${line}\n`
            pre.appendChild(l)
          }
        }
      }
      file.appendChild(pre)
      root.appendChild(file)
    }
  }

  render(ctx)
  return {
    /** New related events (another change of this call): redraw. */
    update(c) {
      ctx = c
      render(c)
    },
    /** Removed from the card. */
    destroy() {
      root.remove()
    },
  }
}
