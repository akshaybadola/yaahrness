// LLMs often emit \( ... \) and \[ ... \] for math; remark-math wants $ ... $ and $$ ... $$.
// Convert those, leaving fenced and inline code untouched.
export function normalizeMath(src) {
  return String(src ?? '')
    .split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/g)
    .map((part, i) =>
      i % 2
        ? part
        : part
            .replace(/\\\[([\s\S]+?)\\\]/g, (_, m) => `\n$$\n${m.trim()}\n$$\n`)
            .replace(/\\\(([\s\S]+?)\\\)/g, (_, m) => `$${m.trim()}$`)
            // a lone-line $$...$$ should be display math, not inline
            .replace(/^[ \t]*\$\$([^\n$]+)\$\$[ \t]*$/gm, (_, m) => `\n$$\n${m.trim()}\n$$\n`),
    )
    .join('')
}

// Concatenate the text of a React node tree (used for the copy button on highlighted code).
export function nodeText(n) {
  if (n == null || typeof n === 'boolean') return ''
  if (typeof n === 'string' || typeof n === 'number') return String(n)
  if (Array.isArray(n)) return n.map(nodeText).join('')
  return nodeText(n.props?.children)
}
