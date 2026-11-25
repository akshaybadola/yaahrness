/**
 * Card for one tool call: arguments or code, status, approval buttons, live output and the files
 * the tool wrote (images, HTML previews in a sandboxed iframe, downloads).
 *
 * Example:
 *   <ToolCard m={toolMessage} chatId={sessionId} onDecide={(callId, 'run' | 'deny' | 'always') => ...} />
 */
import { memo } from 'react'
import Markdown from '../Markdown.jsx'
import { fileUrl } from '../api.js'

const LANG = {
  python: 'python',
  js: 'javascript',
  jsx: 'jsx',
  ts: 'typescript',
  tsx: 'tsx',
  react: 'tsx',
}
const STATUS = {
  pending: 'Waiting for approval',
  running: 'Running…',
  done: 'Done',
  error: 'Failed',
  denied: 'Denied',
  cancelled: 'Cancelled',
  interrupted: 'Interrupted',
}

/**
 * Markdown code fence that is longer than any backtick run inside the code, so the code cannot
 * break out of it.
 *
 * @param {string} lang
 * @param {string} code
 * @returns {string}
 */
const fence = (lang, code) => {
  const longest = Math.max(2, ...(code.match(/`+/g) || []).map((s) => s.length))
  const f = '`'.repeat(longest + 1)
  return `${f}${lang}\n${code}\n${f}`
}

/** Human readable file size. */
const kb = (n) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`)

/**
 * The files a tool wrote: images inline, HTML in a sandboxed iframe, everything else as a link.
 *
 * @param {{files: {path: string, mime?: string, size: number}[], chatId: string}} props
 */
function Files({ files, chatId }) {
  return (
    <div className="tool-files">
      {files.map((f) => {
        const url = fileUrl(chatId, f.path)
        if (f.mime?.startsWith('image/')) {
          return (
            <a key={f.path} href={url} target="_blank" rel="noreferrer" title={f.path}>
              <img src={url} alt={f.path} loading="lazy" />
            </a>
          )
        }
        if (f.mime === 'text/html') {
          return (
            <div key={f.path} className="preview">
              <div className="preview-head">
                <span>{f.path}</span>
                <a href={url} target="_blank" rel="noreferrer">
                  open ↗
                </a>
              </div>
              {/* untrusted code: opaque origin (sandbox) and the server adds a CSP with no network */}
              <iframe
                title={f.path}
                sandbox="allow-scripts"
                referrerPolicy="no-referrer"
                src={url}
              />
            </div>
          )
        }
        return (
          <a key={f.path} className="file" href={url} target="_blank" rel="noreferrer">
            📄 {f.path} <span>({kb(f.size)})</span>
          </a>
        )
      })}
    </div>
  )
}

/**
 * Render a tool message.
 *
 * @param {{m: object, chatId: string, onDecide: (callId: string, choice: string) => void}} props
 */
/**
 * Collapsible tool output: live stdout/stderr while running (open), then collapsed with a one-line
 * preview; the result text of tools without stdout (most plugin tools) is shown the same way.
 * Errors and denials stay open.
 *
 * @param {{m: object}} props
 */
function ToolOutput({ m }) {
  const live = m.status === 'running'
  const failed = m.status === 'error' || m.status === 'denied'
  const text = m.stdout || m.stderr ? null : m.content
  if (!m.stdout && !m.stderr && !text) {
    return null
  }
  if (m.status === 'pending') {
    return null
  }
  const first = String(m.stdout || m.stderr || text || '')
    .trim()
    .split('\n')[0]
    .slice(0, 100)
  const lines =
    String(m.stdout || '').split('\n').length + String(m.stderr || '').split('\n').length
  return (
    <details className="tool-output" open={live || failed}>
      <summary>
        {live ? 'Output (live)' : failed ? 'Error' : 'Output'}
        {!live && first ? <span className="tool-preview"> · {first}</span> : null}
        {m.stdout || m.stderr ? <span className="tool-preview"> · {lines} lines</span> : null}
      </summary>
      {m.stdout || m.stderr ? (
        <pre className="tool-out">
          {m.stdout}
          {m.stderr && <span className="stderr">{m.stderr}</span>}
        </pre>
      ) : (
        <pre className="tool-out">{text}</pre>
      )}
    </details>
  )
}

export default memo(function ToolCard({ m, chatId, onDecide }) {
  const code = typeof m.args?.code === 'string' ? m.args.code : null
  const lang = LANG[m.args?.language] || ''
  const detail =
    m.status === 'done' || m.status === 'error'
      ? [
          m.exitCode != null ? `exit ${m.exitCode}` : null,
          m.durationMs != null ? `${(m.durationMs / 1000).toFixed(1)}s` : null,
        ]
          .filter(Boolean)
          .join(' · ')
      : ''
  return (
    <div className={`tool ${m.status}`}>
      <div className="tool-head">
        <span>
          🛠 {m.name}
          {m.args?.language ? ` · ${m.args.language}` : ''}
        </span>
        <span className="chip">
          {STATUS[m.status] || m.status}
          {detail ? ` · ${detail}` : ''}
        </span>
      </div>

      <details open={m.status === 'pending' || m.status === 'running'}>
        <summary>{code ? 'Code' : 'Arguments'}</summary>
        <Markdown>
          {code ? fence(lang, code) : fence('json', JSON.stringify(m.args ?? {}, null, 2))}
        </Markdown>
      </details>

      {m.status === 'pending' && (
        <div className="tool-actions">
          {m.approvalReason && <span className="tool-note">{m.approvalReason}</span>}
          <button className="primary" onClick={() => onDecide(m.toolCallId, 'run')}>
            {m.tier === 'APPROVE' ? 'Approve' : 'Run in sandbox'}
          </button>
          <button onClick={() => onDecide(m.toolCallId, 'deny')}>Deny</button>
          {m.tier !== 'APPROVE' && (
            <button
              className="ghost"
              onClick={() => onDecide(m.toolCallId, 'always')}
              title={`Allow ${m.name} for the rest of this chat without asking`}
            >
              Always allow
            </button>
          )}
        </div>
      )}

      <ToolOutput m={m} />
      {m.files?.length > 0 && <Files files={m.files} chatId={m.session || chatId} />}
    </div>
  )
})
