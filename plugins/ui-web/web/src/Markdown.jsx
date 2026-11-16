import { memo, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import remarkBreaks from 'remark-breaks'
import rehypeKatex from 'rehype-katex'
import rehypeHighlight from 'rehype-highlight'
import 'katex/dist/katex.min.css'
import 'highlight.js/styles/github-dark.css'
import { nodeText, normalizeMath } from './markdown.js'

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

// breaks=true keeps single newlines (for what the user types with Shift+Enter)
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
