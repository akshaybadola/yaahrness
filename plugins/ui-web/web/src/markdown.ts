/**
 * Markdown helpers.
 *
 * Example:
 *   normalizeMath('Energy \\(E=mc^2\\)')   // 'Energy $E=mc^2$'
 *   nodeText(<b>hi <i>there</i></b>)         // 'hi there'
 */

/**
 * LLMs often emit \( ... \) and \[ ... \] for math; remark-math wants $ ... $ and $$ ... $$.
 * Convert those, leaving fenced and inline code untouched.
 *
 * @param src  Markdown source
 */
export function normalizeMath(src: string | null | undefined): string {
  return String(src ?? '')
    .split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/g)
    .map((part, i) =>
      i % 2
        ? part
        : part
            .replace(/\\\[([\s\S]+?)\\\]/g, (_, m: string) => `\n$$\n${m.trim()}\n$$\n`)
            .replace(/\\\(([\s\S]+?)\\\)/g, (_, m: string) => `$${m.trim()}$`)
            // a lone-line $$...$$ should be display math, not inline
            .replace(
              /^[ \t]*\$\$([^\n$]+)\$\$[ \t]*$/gm,
              (_, m: string) => `\n$$\n${m.trim()}\n$$\n`,
            ),
    )
    .join('')
}

/**
 * Concatenate the text of a React node tree (used for the copy button on highlighted code).
 *
 * @param n  React node
 */
export function nodeText(n: unknown): string {
  if (n == null || typeof n === 'boolean') {
    return ''
  }
  if (typeof n === 'string' || typeof n === 'number') {
    return String(n)
  }
  if (Array.isArray(n)) {
    return n.map(nodeText).join('')
  }
  return nodeText((n as { props?: { children?: unknown } }).props?.children)
}
