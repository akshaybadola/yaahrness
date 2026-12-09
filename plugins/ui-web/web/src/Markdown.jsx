/**
 * Markdown renderer with GitHub tables, math (KaTeX), syntax highlighting and a copy button on
 * code blocks.
 *
 * Example:
 *   <Markdown>{'**bold** and $E=mc^2$'}</Markdown>
 *   <Markdown breaks>{userTypedText}</Markdown>     // keeps single newlines
 */
import { memo, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import remarkBreaks from 'remark-breaks'
import rehypeKatex from 'rehype-katex'
import rehypeHighlight from 'rehype-highlight'
import 'katex/dist/katex.min.css'
import 'highlight.js/styles/github-dark.css'
import { nodeText, normalizeMath } from './markdown.ts'

/**
 * A `<pre>` replacement that shows the language and a copy button.
 *
 * @param {{children: any}} props  the <code> element produced by the highlighter
 */
function CodeBlock({ children }) {
  const [copied, setCopied] = useState(false)
  const lang = /language-([\w-]+)/.exec(children?.props?.className || '')?.[1]
  return (
    <div className="code">
      <div className="code-head">
        <span>{lang || 'code'}</span>
        <button
          onClick={() => {
            navigator.clipboard.writeText(nodeText(children).replace(/\n$/, ''))
            setCopied(true)
            setTimeout(() => setCopied(false), 1200)
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre>{children}</pre>
    </div>
  )
}

const REMARK = [remarkGfm, remarkMath]
const REMARK_BREAKS = [remarkGfm, remarkMath, remarkBreaks]
const REHYPE = [
  [rehypeKatex, { throwOnError: false, strict: false }],
  [rehypeHighlight, { ignoreMissing: true }],
]

/**
 * Render Markdown text. `breaks` keeps single newlines (for what the user types with Shift+Enter).
 *
 * @param {{children: string, breaks?: boolean}} props
 */
export default memo(function Markdown({ children, breaks = false }) {
  return (
    <ReactMarkdown
      remarkPlugins={breaks ? REMARK_BREAKS : REMARK}
      rehypePlugins={REHYPE}
      components={{ pre: CodeBlock }}
    >
      {normalizeMath(children)}
    </ReactMarkdown>
  )
})
