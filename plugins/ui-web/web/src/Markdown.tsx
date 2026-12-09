/**
 * Markdown renderer with GitHub tables, math (KaTeX), syntax highlighting and a copy button on
 * code blocks.
 *
 * Example:
 *   <Markdown>{'**bold** and $E=mc^2$'}</Markdown>
 *   <Markdown breaks>{userTypedText}</Markdown>     // keeps single newlines
 */
import { isValidElement, memo, useState } from 'react'
import type { ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import type { Options } from 'react-markdown'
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
 * @param props  the <code> element produced by the highlighter
 */
function CodeBlock({ children }: { children?: ReactNode }) {
  const [copied, setCopied] = useState(false)
  const cls = isValidElement<{ className?: string }>(children) ? children.props.className : ''
  const lang = /language-([\w-]+)/.exec(cls || '')?.[1]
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

const REMARK: Options['remarkPlugins'] = [remarkGfm, remarkMath]
const REMARK_BREAKS: Options['remarkPlugins'] = [remarkGfm, remarkMath, remarkBreaks]
const REHYPE: Options['rehypePlugins'] = [
  [rehypeKatex, { throwOnError: false, strict: false }],
  [rehypeHighlight, { ignoreMissing: true }],
]

/**
 * Render Markdown text. `breaks` keeps single newlines (for what the user types with Shift+Enter).
 */
export default memo(function Markdown({
  children,
  breaks = false,
}: {
  children: string
  breaks?: boolean
}) {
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
