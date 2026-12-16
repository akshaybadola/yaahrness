/**
 * Browser-side client for the kernel API (docs/KERNEL_HTTP_API.md) and the plugins this UI uses.
 *
 * Example:
 *   await hello()                                   // throws "Not signed in ..." without the cookie
 *   const id = await createSession('My chat')
 *   await sendMessage(id, { text: 'hi', settings: { tools: 'off' } })
 *   new EventSource(streamUrl(id, 0))               // live events
 */
// Auth: the sign-in cookie (HttpOnly, set by the one-time login link) rides along with every
// same-origin request, <img>/<iframe>/EventSource included. Requests that change something also
// send `x-harness-request: 1` (kernel/auth.ts); the page never sees the API token.

import type { BlobRef, Contribution, FlatSettings, ImageRef, UiEvent } from './types.ts'

/* eslint-disable @typescript-eslint/no-explicit-any -- JSON from the kernel: callers read what
   they use */

/** Headers every state-changing request sends. */
export const REQUEST_HEADERS = { 'x-harness-request': '1' }

/** A plugin as GET /hello lists it. */
export interface HelloPlugin {
  id: string
  status: string
  error?: string
}

/** The GET /hello payload. */
export interface Hello {
  authenticated?: boolean
  login?: string
  plugins: HelloPlugin[]
  tools?: unknown[]
  [k: string]: unknown
}

/** One provider in GET /llm/config. */
export interface LlmProviderStatus {
  ok: boolean
  /** named instances: the name to show, and the upstream API */
  label?: string
  api?: string
  endpoint?: string
  model?: string
  models?: string[]
  missing: string[]
}

export type LlmConfig = Partial<Record<string, LlmProviderStatus>>

export interface SandboxHealth {
  ok: boolean
  problems?: string[]
  warnings?: string[]
}

/** A session in the list (live or archived). */
export interface SessionSummary {
  id: string
  title: string
  updated: number
  fork?: unknown
  /** written by plugins (event streams, notifications), not a chat */
  feed?: boolean
}

export interface SearchHit {
  seq: number
  kind: string
  snippet: string
}

export interface SearchResult {
  id: string
  title: string
  updated: number
  hits: SearchHit[]
}

/** A message waiting for the agent (not in the log yet). */
export interface QueuedMessage {
  id: string
  text: string
  images: number
}

export interface AgentStatus {
  running: boolean
  queued?: QueuedMessage[]
}

/** A named slice of a plugin's tools a chat can switch (agent-loop). */
export interface SessionToolset {
  id: string
  about: string
  enabled: boolean
  tools: string[]
}

/** A plugin a chat can switch (agent-loop). */
export interface SessionPlugin {
  id: string
  enabled: boolean
  tools: string[]
  context: string[]
  /** present only for a plugin that declares toolsets */
  toolsets?: SessionToolset[]
}

export interface SessionPlugins {
  plugins: SessionPlugin[]
  disabled: string[]
  /** `<plugin>.<toolset>` switched off */
  disabledToolsets?: string[]
}

/** Rough size of what the model sees, by part (estimates in tokens). */
export interface ContextBreakdown {
  system: number
  tools: number
  toolCount?: number
  summary?: number
  history: number
  messages: number
  hidden?: number
  [k: string]: unknown
}

export type CompactResult =
  | { upto: number; before: number; after: number; skipped?: undefined }
  | { upto?: undefined; skipped: string; before?: number; after?: number }

/** A tool call waiting for a human (GET /approvals). */
export interface PendingApproval {
  session: string
  call_id: string
  tool: string
  owner?: string
  /** 'agent', 'user' or a plugin id */
  actor?: string
  title?: string
  description?: string
  reason?: string
  args?: Record<string, unknown>
  ts: number
}

/** A folder a plugin asks for (GET /access-requests). */
export interface AccessRequest {
  path: string
  mode?: 'ro' | 'rw'
  source: string
}

export interface PluginAccessRequests {
  plugin: string
  description: string
  where?: { mode?: string; confinement?: { mode?: string } }
  requests: AccessRequest[]
}

/** The body of an approval answer. */
export interface Decision {
  granted: boolean
  remember?: boolean
  reason?: string
  scope?: 'plugin'
  args?: Record<string, unknown>
}

/** The body of a user message. */
export interface MessageBody {
  text: string
  images: ImageRef[]
  meta?: unknown[]
  settings: FlatSettings
  queue?: boolean
  interrupt?: boolean
}

/**
 * Parse a JSON response, turning error responses into thrown Errors with the server's message.
 */
async function json(res: Response): Promise<any> {
  if (!res.ok || !(res.headers.get('content-type') || '').includes('json')) {
    let message = ''
    try {
      message = (await res.json()).error?.message ?? ''
    } catch {
      message = ''
    }
    throw new Error(message || `${res.status} ${res.statusText}`)
  }
  return res.json()
}

/**
 * Send a JSON request (cookie + x-harness-request).
 */
function post(url: string, body?: unknown, method = 'POST'): Promise<any> {
  return fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', ...REQUEST_HEADERS },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }).then(json)
}

/**
 * Contact the kernel.
 *
 * @returns the /hello payload (plugins, tools, services)
 * @throws when the API is not reachable or this browser is not signed in
 */
export async function hello(): Promise<Hello> {
  const res = await fetch('/api/hello').catch(() => null)
  if (!res || !res.ok || !(res.headers.get('content-type') || '').includes('json')) {
    throw new Error(
      'Cannot reach /api/hello — start the app with `npm run dev`, `npm run preview` or `npm start`.',
    )
  }
  const info = (await res.json()) as Hello
  if (info.authenticated === false) {
    throw new Error(`Not signed in. ${info.login || ''}`.trim())
  }
  return info
}

/** Sign this browser out (clears the cookie). */
export const logout = () => post('/api/logout', {})

/** The signed-in user's name behind a multi-user gateway ('' when there is none). */
export const gatewayUser = async (): Promise<string> => {
  const r = await fetch('/_gw/me').catch(() => null)
  if (!r || !r.ok || !String(r.headers.get('content-type')).includes('json')) {
    return ''
  }
  const j = (await r.json().catch(() => null)) as { user?: unknown } | null
  return typeof j?.user === 'string' ? j.user : ''
}

/** Which LLM providers are configured on the server. */
export const llmConfig = (): Promise<LlmConfig> => fetch('/api/llm/config').then(json)

/** Sandbox health (backend, problems, warnings). */
export const sandboxHealth = (): Promise<SandboxHealth> => fetch('/api/code-exec/health').then(json)

/** Contributions other plugins declared for an extension point (e.g. "ui.renderer"). */
export const contributions = (point: string): Promise<Contribution[]> =>
  fetch(`/api/contributions?point=${encodeURIComponent(point)}`)
    .then(json)
    .then((j) => j.contributions)

/** All sessions, newest activity first. */
export const listSessions = (): Promise<SessionSummary[]> =>
  fetch('/api/sessions')
    .then(json)
    .then((j) => j.sessions)

/** Create a session and return its id. */
export const createSession = (title: string): Promise<string> =>
  post('/api/sessions', { title }).then((j) => j.id)

/** Delete a session. */
export const deleteSession = (id: string) => post(`/api/sessions/${id}`, undefined, 'DELETE')

/** Archive a session (its log moves to sessions/archive/; files are kept). */
export const archiveSession = (id: string) => post(`/api/sessions/${id}/archive`)

/** Archived sessions `{sessions: [...]}`. */
export const archivedSessions = (): Promise<{ sessions: SessionSummary[] }> =>
  fetch('/api/archive').then(json)

/** Make an archived session live again. */
export const restoreSession = (id: string) => post(`/api/archive/${id}/restore`)

/** Delete an archived session for good (log and workspace). */
export const deleteArchived = (id: string) => post(`/api/archive/${id}`, undefined, 'DELETE')

/** Change a session's title. */
export const renameSession = (id: string, title: string) =>
  post(`/api/sessions/${id}/title`, { title })

/** Events of a session after a sequence number. */
export const getEvents = (id: string, since = 0): Promise<{ events: UiEvent[] }> =>
  fetch(`/api/sessions/${id}/events?since=${since}`).then(json)

/** Append a UI event of a kind some plugin accepts (e.g. "agent-loop.settings"). */
export const postEvent = (id: string, kind: string, payload: unknown) =>
  post(`/api/sessions/${id}/events`, { kind, payload })

/** Plugins that add tools or context, and whether each is on for a session (agent-loop). */
export const sessionPlugins = (id: string): Promise<SessionPlugins> =>
  fetch(`/api/agent-loop/sessions/${id}/plugins`).then(json)

/** What the model is offered in a chat now (GET /api/agent-loop/sessions/:id/view). */
export interface SessionView {
  /** the mode in force; null when modes are off */
  mode: {
    id: string
    pinned: boolean
    by: string
    reason: string
    when: string
    playbook: string | null
    tiers?: string[] | null
    callBudget?: number | null
    source: string
  } | null
  modes: Array<{
    id: string
    when: string
    source: string
    toolsets: string[]
    off: string[]
    playbook: string | null
    tiers?: string[] | null
    callBudget?: number | null
  }>
  /** the system prompt as last logged */
  system: string
  blocks: Array<{
    id: string
    plugin: string
    toolset: string | null
    playbook: string | null
    offered: boolean
    chars: number
    text: string
  }>
  tools: Array<{
    name: string
    group: string
    offered: boolean
    loaded: boolean
    description: string
    sent: boolean
  }>
}

/** The chat's mode and what the model is offered in it (shown as plain text only). */
export const sessionView = (id: string): Promise<SessionView> =>
  fetch(`/api/agent-loop/sessions/${id}/view`).then(json)

/** Pin a mode for the chat, or hand it back to the router (`null`). */
export const setMode = (id: string, mode: string | null) =>
  postEvent(id, 'agent-loop.mode', { mode })

/**
 * Switch plugins and toolsets off for one session ({disabled: [plugin ids], disabledToolsets:
 * ["<plugin>.<toolset>"]}; the latest event wins, so both lists are always sent).
 */
export const setSessionPlugins = (
  id: string,
  disabled: string[],
  disabledToolsets: string[] = [],
) => postEvent(id, 'agent-loop.plugins', { disabled, disabledToolsets })

/** Fork a session at an event and return the new session id. */
export const forkSession = (id: string, at: number, title?: string): Promise<string> =>
  post(`/api/sessions/${id}/fork`, { at, title }).then((j) => j.id)

/**
 * Send a user message ({text, images, settings, queue?}) and start the agent. Images are data URLs
 * or {blob, mime} refs of stored images. With `queue: true` a message sent during a run waits and
 * joins the run after its current tool step (-> {queued, id}).
 */
export const sendMessage = (
  id: string,
  body: MessageBody,
): Promise<{ queued?: boolean; id?: string }> =>
  post(`/api/agent-loop/sessions/${id}/message`, body)

/** Take back a queued message (-> {ok, text}; 404 once the agent picked it up). */
export const unqueue = (id: string, qid: string): Promise<{ ok: boolean; text?: string }> =>
  post(`/api/agent-loop/sessions/${id}/queue/${encodeURIComponent(qid)}`, undefined, 'DELETE')

/** Search all sessions' titles and messages (-> [{id, title, updated, hits:[{seq, kind, snippet}]}]). */
export const searchSessions = (q: string): Promise<SearchResult[]> =>
  fetch(`/api/ui-web/search?q=${encodeURIComponent(q)}`)
    .then(json)
    .then((j) => j.results)

/** Run the agent again without a new user message. */
export const wake = (id: string, settings: FlatSettings) =>
  post(`/api/agent-loop/sessions/${id}/wake`, { settings })

/** Cancel the agent's current run. */
export const stop = (id: string) => post(`/api/agent-loop/sessions/${id}/stop`, {})

/** Is the agent running in this session? */
export const agentStatus = (id: string): Promise<AgentStatus> =>
  fetch(`/api/agent-loop/sessions/${id}/status`)
    .then(json)
    .catch(() => ({ running: false }))

/** Rough size of what the model sees, by part (-> {system, tools, summary, history, messages}). */
export const contextBreakdown = (id: string): Promise<ContextBreakdown> =>
  fetch(`/api/agent-loop/sessions/${id}/context`).then(json)

/** What the model gets in place of the summarized events (GET agent-loop summaries/:seq). */
export interface SummaryView {
  seq: number
  /** a summary in the first format: the model sees its notes as one message, nothing else */
  legacy: boolean
  compaction: Record<string, any> | null
  summaries: {
    seq: number
    from: number
    upto: number
    model: string | null
    goal: { lines: number; dropped: number; carried?: true } | null
    manual: boolean
    chunk: { i: number; n: number } | null
    merged: number[] | null
  }[]
  sections: {
    notes: string | null
    goal: string[]
    said: { text: string; count: number; leftOut: number } | null
    pinned: string[]
  }
}

/** The model's view of a compaction (or of a summary written before compaction events existed). */
export const summaryView = (id: string, seq: number): Promise<SummaryView> =>
  fetch(`/api/agent-loop/sessions/${id}/summaries/${seq}`).then(json)

/** Summarize the older part of the chat now (-> {upto} or {skipped}). */
export const compact = (id: string, keep?: number): Promise<CompactResult> =>
  post(`/api/agent-loop/sessions/${id}/compact`, keep ? { keep } : {})

/** Answer a pending tool approval ({granted, remember, reason, args?}); args = edited arguments. */
export const decide = (session: string, callId: string, body: Decision) =>
  post(`/api/approvals/${encodeURIComponent(callId)}`, { session, ...body })

/** Import old chats (localStorage or JSON export) as sessions. */
export const importChats = (conversations: unknown[]): Promise<{ ids: string[] }> =>
  post('/api/ui-web/import', { conversations })

/** URL of a file the sandbox wrote (the cookie authenticates it; no token in the URL). */
export const fileUrl = (session: string, path: string) =>
  `/api/code-exec/file?session=${encodeURIComponent(session)}&path=${encodeURIComponent(path)}`

/** URL of a stored blob (an image attached to a message). */
export const blobUrl = (b: BlobRef) => `/api/blobs/${b.blob}?mime=${encodeURIComponent(b.mime)}`

/** URL of a session's live event stream (resumes after `since`). */
export const streamUrl = (id: string, since: number) => `/api/sessions/${id}/stream?since=${since}`

/** URL of the global "something changed" stream used to refresh the session list. */
export const globalStreamUrl = '/api/stream'

/**
 * One shared connection to the global stream for the whole page, fanned out to every listener.
 *
 * The kernel speaks HTTP/1.1, and browsers allow 6 connections per host across all tabs: each
 * EventSource holds one for good. With one per component (app, requests, toasts, a plugin
 * panel...) plus the chat's stream and a console's, the 6 were used up and further requests
 * (a console's keystrokes) queued forever. Use this instead of `new EventSource(globalStreamUrl)`.
 *
 * Example:
 *   const off = onGlobal('session', (e) => refresh(JSON.parse(e.data)))
 *   off()   // the connection closes when the last listener goes
 *
 * @param type  SSE event name, e.g. "session"
 * @returns unsubscribe
 */
export function onGlobal(type: string, fn: (e: MessageEvent) => void): () => void {
  if (!shared.es) {
    shared.es = new EventSource(globalStreamUrl)
  }
  let set = shared.listeners.get(type)
  if (!set) {
    set = new Set()
    shared.listeners.set(type, set)
    shared.es.addEventListener(type, (e: MessageEvent) => {
      for (const f of shared.listeners.get(type) || []) {
        try {
          f(e)
        } catch (err) {
          console.error('global stream listener failed', err)
        }
      }
    })
  }
  set.add(fn)
  shared.count++
  return () => {
    if (set.delete(fn)) {
      shared.count--
    }
    if (shared.count === 0 && shared.es) {
      shared.es.close()
      shared.es = null
      shared.listeners.clear()
    }
  }
}
const shared: {
  es: EventSource | null
  listeners: Map<string, Set<(e: MessageEvent) => void>>
  count: number
} = { es: null, listeners: new Map(), count: 0 }

/** Configuration editor data (GET /config). */
export const getConfig = (): Promise<any> => fetch('/api/config').then(json)

/** Save a plugin's settings: `{values: {key: value|null}}` or `{config: {...}}`. */
export const savePluginConfig = (
  id: string,
  body: { values: Record<string, unknown> } | { config: Record<string, unknown> },
) => post(`/api/config/plugins/${id}`, body, 'PUT')

/** Save kernel options by their path in the config file: `{values: {'server.port': 8788}}`. */
export const saveKernel = (body: { values: Record<string, unknown> }) =>
  post('/api/config/kernel', body, 'PUT')

/**
 * Approve, deny or revoke folders a plugin asks for:
 * `{approve: [{path, mode?}], deny: [{path}], revoke: [path] | 'all'}`. A denial mounts nothing; it
 * only stops the request modal from asking again.
 */
export const setPluginMounts = (
  id: string,
  body: {
    approve?: { path: string; mode?: string | undefined }[]
    deny?: { path: string }[]
    revoke?: string[] | 'all'
  },
) => post(`/api/config/mounts/${id}`, body)

/** Tool calls waiting for approval in every session, oldest first (`{approvals: [...]}`). */
export const pendingApprovals = (): Promise<{ approvals: PendingApproval[] }> =>
  fetch('/api/approvals').then(json)

/** Folder access plugins ask for that is neither approved nor denied (`{plugins: [...]}`). */
export const accessRequests = (): Promise<{ plugins: PluginAccessRequests[] }> =>
  fetch('/api/access-requests').then(json)

/** Enable or disable a plugin (applies after a restart). */
export const setPluginEnabled = (id: string, enabled: boolean, opts: object = {}) =>
  post('/api/config/enabled', { id, enabled, ...opts }, 'PUT')

/** What else changes when a plugin is switched: {enable, disable, problems, confirm}. */
export const planPluginEnabled = (id: string, enabled: boolean): Promise<any> =>
  fetch(`/api/config/plan?id=${encodeURIComponent(id)}&enabled=${enabled}`).then(json)

/**
 * Set or remove variables by name: `{set: {KEY: value}, unset: [KEY]}`. The Config tab uses it for
 * process variables (`env.KEY`); a name that is an option is written where the file holds it.
 */
export const saveEnv = (body: { set?: Record<string, string>; unset?: string[] }) =>
  post('/api/config/env', body, 'PUT')
/** Choose the config file: `{config?: path | null, copy?}`; used after a restart. */
export const saveLocations = (body: { config?: string | null; copy?: boolean }) =>
  post('/api/config/locations', body, 'PUT')
/** Plugins a chat can switch and the defaults for new chats (agent-loop). */
export const defaultSessionPlugins = () => fetch('/api/agent-loop/plugins').then(json)

/** Restart the kernel in-process (reload the page afterwards; the sign-in cookie stays valid). */
export const restartKernel = () => post('/api/config/restart', {})
/** Restart running sandbox containers (files kept); `{restarted: n}`. */
export const restartSandbox = () => post('/api/config/sandbox/restart', {})

/**
 * Upload a file into the session's sandbox workspace (sandbox-files; starts the container first).
 *
 * @param id  session id
 */
export const uploadFile = (
  id: string,
  file: File,
): Promise<{ path: string; size: number; workdir: string }> =>
  fetch(`/api/sandbox-files/sessions/${id}/upload?name=${encodeURIComponent(file.name)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', ...REQUEST_HEADERS },
    body: file,
  }).then(json)
