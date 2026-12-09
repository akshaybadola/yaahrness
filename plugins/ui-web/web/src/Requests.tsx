/**
 * Request modal: asks the user about things waiting for them outside the open chat, one at a time:
 *   - tool calls waiting for approval in another session (an agent run in the background, a plugin
 *     such as sandbox-console dispatching in its own session), from GET /approvals;
 *   - folders a plugin asks to access that are neither approved nor denied, from
 *     GET /access-requests.
 * Each request says who asks for what and what Approve and Deny will do. Tool approvals in the open
 * chat keep their inline card and are not repeated here. "Later" hides a request until the page is
 * reloaded.
 *
 * Example:
 *   <Requests activeId={activeId} hidden={showSettings} onOpenSession={setActiveId} />
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import * as api from './api.ts'
import type { AccessRequest, PendingApproval, PluginAccessRequests } from './api.ts'
import { own } from './util.ts'

/** One entry of the request queue. */
type Request =
  | { type: 'tool'; key: string; a: PendingApproval }
  | { type: 'folder'; key: string; p: PluginAccessRequests; r: AccessRequest }

interface Props {
  activeId?: string | null
  hidden?: boolean
  ready?: boolean
  onOpenSession?: (id: string) => void
}

/** Event kinds on the global stream that change the list of pending tool approvals. */
const APPROVAL_KINDS = new Set(['approval_request', 'approval', 'tool_result'])

/** Where a folder request comes from, in words. */
const SOURCE: Record<string, string> = {
  manifest: 'declared in its plugin.json',
  config: 'a folder named in its settings',
}

/**
 * What approving a folder does for this plugin, given where it runs.
 */
function folderEffect(where: PluginAccessRequests['where'], mode: string | undefined): string {
  const what =
    mode === 'rw'
      ? 'it can read, change and delete every file in it'
      : 'it can read every file in it, but not change anything'
  if (where?.mode === 'process' && where.confinement?.mode === 'bwrap') {
    return `the folder is mounted into the plugin's sandbox after a restart; ${what}.`
  }
  if (where?.mode?.startsWith('host:')) {
    return `its plugin host may open the folder after a restart; ${what}.`
  }
  return (
    'The approval is recorded, but this plugin is not confined right now, so it can reach the ' +
    'folder already; the approval decides what it sees once it runs confined.'
  )
}

/** Short, readable arguments of a tool call (a command or code field first). */
function Args({ args }: { args: Record<string, unknown> | undefined }) {
  const main = ['cmd', 'command', 'code'].find((k) => typeof args?.[k] === 'string')
  const rest = { ...(args || {}) }
  if (main) {
    delete rest[main]
  }
  const text = JSON.stringify(rest, null, 1)
  return (
    <>
      {main && <pre className="req-code">{String(args?.[main])}</pre>}
      {Object.keys(rest).length > 0 && (
        <pre className="req-args">{text.length > 1500 ? text.slice(0, 1500) + '\n…' : text}</pre>
      )}
    </>
  )
}

/**
 * The request modal.
 *
 * @param
 *   props  `hidden`: do not show now (e.g. while the settings dialog is open); `ready`: the API
 *   token is loaded (GET /hello answered), needed for the folder requests
 */
export default function Requests({ activeId, hidden = false, ready = true, onOpenSession }: Props) {
  const [approvals, setApprovals] = useState<PendingApproval[]>([])
  const [folders, setFolders] = useState<PluginAccessRequests[]>([])
  const [later, setLater] = useState(() => new Set<string>())
  const [remember, setRemember] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [restart, setRestart] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const loadApprovals = useCallback(() => {
    api
      .pendingApprovals()
      .then((r) => setApprovals(r.approvals || []))
      .catch(() => {})
  }, [])
  const loadFolders = useCallback(() => {
    api
      .accessRequests()
      .then((r) => setFolders(r.plugins || []))
      .catch(() => {})
  }, [])

  useEffect(() => {
    if (ready) {
      loadFolders()
    }
  }, [ready, loadFolders])

  useEffect(() => {
    loadApprovals()
    const off = api.onGlobal('session', (e) => {
      let kind = ''
      try {
        kind = JSON.parse(e.data).kind
      } catch {
        // not JSON: refresh anyway
      }
      if (!kind || APPROVAL_KINDS.has(kind)) {
        clearTimeout(timer.current)
        timer.current = setTimeout(loadApprovals, 150)
      }
    })
    /** The window came back into focus: reload approvals and folder requests. */
    const onFocus = () => {
      loadApprovals()
      loadFolders()
    }
    window.addEventListener('focus', onFocus)
    return () => {
      off()
      clearTimeout(timer.current)
      window.removeEventListener('focus', onFocus)
    }
  }, [loadApprovals, loadFolders])

  // one queue: tool calls first (something is waiting on them), then folder requests
  const queue: Request[] = [
    ...approvals
      .filter((a) => a.session !== activeId)
      .map((a): Request => ({ type: 'tool', key: `tool:${a.session}:${a.call_id}`, a })),
    ...folders.flatMap((p) =>
      p.requests.map((r): Request => ({
        type: 'folder',
        key: `folder:${p.plugin}:${r.path}`,
        p,
        r,
      })),
    ),
  ].filter((x) => !later.has(x.key))
  const cur = queue[0]

  useEffect(() => {
    setRemember(false)
    setError('')
  }, [cur?.key])

  if (hidden || (!cur && !restart)) {
    return null
  }

  /** Run one decision, then refresh the lists. */
  async function act(fn: () => Promise<unknown>) {
    setBusy(true)
    setError('')
    try {
      await fn()
    } catch (e) {
      setError((e as Error)?.message || String(e))
    } finally {
      setBusy(false)
      loadApprovals()
      loadFolders()
    }
  }
  const skip = () => cur && setLater(new Set([...later, cur.key]))

  if (!cur) {
    return (
      <div className="overlay">
        <div className="modal requests" role="dialog" aria-label="Restart needed">
          <h2>Restart to apply</h2>
          <p>Folder access changes take effect when the plugins restart.</p>
          {error && <div className="field-err">{error}</div>}
          <div className="row gap">
            <span className="spacer" />
            <button type="button" className="ghost" onClick={() => setRestart(false)}>
              Later
            </button>
            <button
              type="button"
              className="primary"
              disabled={busy}
              onClick={() => act(() => api.restartKernel()).then(() => setRestart(false))}
            >
              Restart now
            </button>
          </div>
        </div>
      </div>
    )
  }

  const count = queue.length > 1 ? ` (1 of ${queue.length})` : ''

  if (cur.type === 'tool') {
    const a = cur.a
    const who =
      a.actor === 'agent' ? (
        <>The agent</>
      ) : a.actor === 'user' ? (
        <>You</>
      ) : (
        <>
          Plugin <b>{a.actor}</b>
        </>
      )
    return (
      <div className="overlay">
        <div className="modal requests" role="dialog" aria-label="Tool approval">
          <h2>Approve a tool call?{count}</h2>
          <p>
            {who} wants to run <b>{a.tool}</b>
            {a.owner && a.owner !== a.actor && <> (a tool of {a.owner})</>} in the chat{' '}
            <b>“{a.title || a.session}”</b>.
          </p>
          {a.description && <p className="muted">{a.description}</p>}
          <Args args={a.args} />
          {a.reason && <p className="muted">Asked because: {a.reason}.</p>}
          <ul className="req-effects">
            <li>
              <b>Approve</b>: the call runs now with these arguments and its result goes back to{' '}
              {a.actor === 'agent' ? 'the agent' : a.actor}.
            </li>
            <li>
              <b>Deny</b>: nothing runs; {a.actor === 'agent' ? 'the agent' : a.actor} gets a
              “denied by the user” result and can carry on without it.
            </li>
          </ul>
          <label className="check">
            <input
              type="checkbox"
              checked={remember}
              onChange={(e) => setRemember(e.target.checked)}
            />
            Also run future <b>{a.tool}</b> calls in this chat without asking
          </label>
          {error && <div className="field-err">{error}</div>}
          <div className="row gap">
            {onOpenSession && (
              <button type="button" className="ghost" onClick={() => onOpenSession(a.session)}>
                Open chat
              </button>
            )}
            <span className="spacer" />
            <button type="button" className="ghost" onClick={skip}>
              Later
            </button>
            <button
              type="button"
              className="danger"
              disabled={busy}
              onClick={() => act(() => api.decide(a.session, a.call_id, { granted: false }))}
            >
              Deny
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                act(() => api.decide(a.session, a.call_id, { granted: true, remember }))
              }
            >
              Approve
            </button>
          </div>
        </div>
      </div>
    )
  }

  const { p, r } = cur
  const rw = r.mode === 'rw'
  return (
    <div className="overlay">
      <div className="modal requests" role="dialog" aria-label="Folder access">
        <h2>Allow folder access?{count}</h2>
        <p>
          Plugin <b>{p.plugin}</b> wants {rw ? <b>read-write</b> : 'read-only'} access to
        </p>
        <pre className="req-code">{r.path}</pre>
        <p className="muted">
          {own(SOURCE, r.source) || r.source}
          {p.description ? ` · ${p.description}` : ''}
        </p>
        <ul className="req-effects">
          <li>
            <b>Approve{rw ? ' read-write' : ''}</b>: {folderEffect(p.where, r.mode)}
          </li>
          <li>
            <b>Deny</b>: the folder is not mounted and you are not asked again; the plugin runs
            without it, and what needs it fails with an error. You can still approve it later under
            Settings → Plugins → {p.plugin}.
          </li>
        </ul>
        {error && <div className="field-err">{error}</div>}
        <div className="row gap">
          <span className="spacer" />
          <button type="button" className="ghost" onClick={skip}>
            Later
          </button>
          <button
            type="button"
            className="danger"
            disabled={busy}
            onClick={() => act(() => api.setPluginMounts(p.plugin, { deny: [{ path: r.path }] }))}
          >
            Deny
          </button>
          <button
            type="button"
            className="primary"
            disabled={busy}
            title={rw ? 'The plugin may change and delete files here' : ''}
            onClick={() =>
              act(async () => {
                await api.setPluginMounts(p.plugin, { approve: [{ path: r.path, mode: r.mode }] })
                setRestart(true)
              })
            }
          >
            Approve{rw ? ' read-write' : ''}
          </button>
        </div>
      </div>
    </div>
  )
}
