/**
 * Card for one tool call: arguments or code, status, approval buttons, live output and the files
 * the tool wrote (images, HTML previews in a sandboxed iframe, downloads).
 *
 * While it waits for approval the arguments can be edited (`onDecide(callId, 'run', args)`); the
 * kernel re-validates them and the policies can still deny. Plugins draw extra parts inside the
 * card through `ui.toolcard` (e.g. sandbox-files' diff).
 *
 * Example:
 *   <ToolCard m={toolMessage} chatId={sessionId} onDecide={(callId, 'run' | 'deny' | 'always' | 'plugin', args?) => ...} />
 */
import { memo, useContext, useMemo, useState } from 'react'
import Markdown from '../Markdown.tsx'
import Mount from '../Mount.tsx'
import { fileUrl } from '../api.ts'
import { ExtContext } from '../extensions.ts'
import type { ToolFile, ToolMsg } from '../types.ts'
import { own } from '../util.ts'

/** What the user chose on a pending call. */
export type Choice = 'run' | 'deny' | 'always' | 'plugin'

/** Answer a pending call: `args` are edited arguments (only with 'run'). */
export type OnDecide = (callId: string, choice: Choice, args?: Record<string, unknown>) => void

const LANG: Record<string, string> = {
  python: 'python',
  js: 'javascript',
  jsx: 'jsx',
  ts: 'typescript',
  tsx: 'tsx',
  react: 'tsx',
}
const STATUS: Record<string, string> = {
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
 */
const fence = (lang: string, code: string) => {
  const longest = Math.max(2, ...(code.match(/`+/g) || []).map((s) => s.length))
  const f = '`'.repeat(longest + 1)
  return `${f}${lang}\n${code}\n${f}`
}

/** Human readable file size. */
const kb = (n: number) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`)

/**
 * The files a tool wrote: images inline, HTML in a sandboxed iframe, everything else as a link.
 */
function Files({ files, chatId }: { files: ToolFile[]; chatId: string }) {
  // only well-formed entries ({path: string}); other tools' `data.files` can be anything
  const ok = files.filter((f) => f && typeof f.path === 'string' && f.path)
  if (!ok.length) {
    return null
  }
  return (
    <div className="tool-files">
      {ok.map((f, i) => {
        const key = `${i}:${f.path}` // index too: the same path can appear twice
        const url = fileUrl(chatId, f.path)
        if (f.mime?.startsWith('image/')) {
          return (
            <a key={key} href={url} target="_blank" rel="noreferrer" title={f.path}>
              <img src={url} alt={f.path} loading="lazy" />
            </a>
          )
        }
        if (f.mime === 'text/html') {
          return (
            <div key={key} className="preview">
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
          <a key={key} className="file" href={url} target="_blank" rel="noreferrer">
            📄 {f.path} <span>({kb(f.size)})</span>
          </a>
        )
      })}
    </div>
  )
}

/**
 * Render a tool message.
 */
/**
 * Collapsible tool output: live stdout/stderr while running (open), then collapsed with a one-line
 * preview; the result text of tools without stdout (most plugin tools) is shown the same way.
 * Errors and denials stay open.
 */
function ToolOutput({ m }: { m: ToolMsg }) {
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
    ?.slice(0, 100)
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

/**
 * Arguments editor shown while a call waits for approval: the code field alone when the tool has
 * one, else the whole JSON.
 */
function ArgsEditor({
  m,
  onRun,
  onCancel,
}: {
  m: ToolMsg
  onRun: (args: Record<string, unknown>) => void
  onCancel: () => void
}) {
  const field = ['code', 'command'].find((k) => typeof m.args?.[k] === 'string')
  const [text, setText] = useState<string>(() =>
    field ? m.args?.[field] : JSON.stringify(m.args ?? {}, null, 2),
  )
  const [error, setError] = useState('')
  /** Parse and hand over the edited arguments. */
  const run = () => {
    if (field) {
      onRun({ ...m.args, [field]: text })
      return
    }
    try {
      const args = JSON.parse(text)
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        throw new Error('arguments must be a JSON object')
      }
      onRun(args)
    } catch (e) {
      setError((e as Error).message)
    }
  }
  return (
    <div className="args-edit">
      <textarea
        value={text}
        spellCheck={false}
        rows={Math.min(20, text.split('\n').length + 1)}
        onChange={(e) => {
          setText(e.target.value)
          setError('')
        }}
      />
      {error && <div className="tool-note error">{error}</div>}
      <div className="tool-actions">
        <button className="primary" onClick={run}>
          Run edited
        </button>
        <button onClick={onCancel}>Cancel</button>
      </div>
    </div>
  )
}

/**
 * Parts other plugins draw inside this card (`ui.toolcard`).
 */
function ToolcardMounts({ m, session }: { m: ToolMsg; session: string | null }) {
  const ext = useContext(ExtContext)
  const mods = ext.toolcards[m.name]
  const api = useMemo(() => ext.makeApi(session), [ext, session])
  const ctx = useMemo(
    () => ({ call: m, related: m.related || [], session, api }),
    [m, session, api],
  )
  if (!mods?.length) {
    return null
  }
  return (
    <>
      {mods.map((x, i) => (
        <Mount key={`${x.plugin}-${i}`} mod={x.mod} ctx={ctx} />
      ))}
    </>
  )
}

export default memo(function ToolCard({
  m,
  chatId,
  onDecide,
}: {
  m: ToolMsg
  chatId: string | null
  onDecide: OnDecide
}) {
  const [editing, setEditing] = useState(false)
  const code: string | null = typeof m.args?.code === 'string' ? m.args.code : null
  const lang = own(LANG, m.args?.language) || ''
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
          {m.edited ? 'edited · ' : ''}
          {own(STATUS, m.status) || m.status}
          {detail ? ` · ${detail}` : ''}
        </span>
      </div>

      <details open={m.status === 'pending' || m.status === 'running'}>
        <summary>{code ? 'Code' : 'Arguments'}</summary>
        <Markdown>
          {code ? fence(lang, code) : fence('json', JSON.stringify(m.args ?? {}, null, 2))}
        </Markdown>
      </details>

      {m.status === 'pending' && editing && (
        <ArgsEditor
          m={m}
          onRun={(args) => {
            setEditing(false)
            onDecide(m.toolCallId, 'run', args)
          }}
          onCancel={() => setEditing(false)}
        />
      )}
      {m.status === 'pending' && !editing && (
        <div className="tool-actions">
          {m.approvalReason && <span className="tool-note">{m.approvalReason}</span>}
          <button className="primary" onClick={() => onDecide(m.toolCallId, 'run')}>
            {m.tier === 'APPROVE' ? 'Approve' : 'Run in sandbox'}
          </button>
          <button onClick={() => setEditing(true)} title="Change the arguments, then run">
            Edit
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
          {m.tier !== 'APPROVE' && m.owner && m.owner !== 'kernel' && (
            <button
              className="ghost"
              onClick={() => onDecide(m.toolCallId, 'plugin')}
              title={`Allow every ${m.owner} tool for the rest of this chat (APPROVE-tier tools still ask)`}
            >
              Allow all {m.owner}
            </button>
          )}
        </div>
      )}

      <ToolcardMounts m={m} session={m.session || chatId} />
      <ToolOutput m={m} />
      {!!m.files?.length && (m.session || chatId) && (
        <Files files={m.files} chatId={m.session || chatId || ''} />
      )}
    </div>
  )
})
