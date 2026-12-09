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
// send `x-harness-request: 1` (kernel/auth.js); the page never sees the API token.

/** Headers every state-changing request sends. */
export const REQUEST_HEADERS = { 'x-harness-request': '1' }

/**
 * Parse a JSON response, turning error responses into thrown Errors with the server's message.
 *
 * @param {Response} res
 * @returns {Promise<any>}
 */
async function json(res) {
  if (!res.ok || !(res.headers.get('content-type') || '').includes('json')) {
    let message = ''
    try {
      message = (await res.json()).error?.message
    } catch {
      message = ''
    }
    throw new Error(message || `${res.status} ${res.statusText}`)
  }
  return res.json()
}

/**
 * Send a JSON request (cookie + x-harness-request).
 *
 * @param {string} url
 * @param {object} [body]
 * @param {string} [method]
 * @returns {Promise<any>}
 */
function post(url, body, method = 'POST') {
  return fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', ...REQUEST_HEADERS },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then(json)
}

/**
 * Contact the kernel.
 *
 * @returns {Promise<object>} the /hello payload (plugins, tools, services)
 * @throws {Error} when the API is not reachable or this browser is not signed in
 */
export async function hello() {
  const res = await fetch('/api/hello').catch(() => null)
  if (!res || !res.ok || !(res.headers.get('content-type') || '').includes('json')) {
    throw new Error(
      'Cannot reach /api/hello — start the app with `npm run dev`, `npm run preview` or `npm start`.',
    )
  }
  const info = await res.json()
  if (info.authenticated === false) {
    throw new Error(`Not signed in. ${info.login || ''}`.trim())
  }
  return info
}

/** Sign this browser out (clears the cookie). */
export const logout = () => post('/api/logout', {})

/** Which LLM providers are configured on the server. */
export const llmConfig = () => fetch('/api/llm/config').then(json)

/** Sandbox health (backend, problems, warnings). */
export const sandboxHealth = () => fetch('/api/code-exec/health').then(json)

/** Contributions other plugins declared for an extension point (e.g. "ui.renderer"). */
export const contributions = (point) =>
  fetch(`/api/contributions?point=${encodeURIComponent(point)}`)
    .then(json)
    .then((j) => j.contributions)

/** All sessions, newest activity first. */
export const listSessions = () =>
  fetch('/api/sessions')
    .then(json)
    .then((j) => j.sessions)

/** Create a session and return its id. */
export const createSession = (title) => post('/api/sessions', { title }).then((j) => j.id)

/** Delete a session. */
export const deleteSession = (id) => post(`/api/sessions/${id}`, undefined, 'DELETE')

/** Archive a session (its log moves to sessions/archive/; files are kept). */
export const archiveSession = (id) => post(`/api/sessions/${id}/archive`)

/** Archived sessions `{sessions: [...]}`. */
export const archivedSessions = () => fetch('/api/archive').then(json)

/** Make an archived session live again. */
export const restoreSession = (id) => post(`/api/archive/${id}/restore`)

/** Delete an archived session for good (log and workspace). */
export const deleteArchived = (id) => post(`/api/archive/${id}`, undefined, 'DELETE')

/** Change a session's title. */
export const renameSession = (id, title) => post(`/api/sessions/${id}/title`, { title })

/** Events of a session after a sequence number. */
export const getEvents = (id, since = 0) =>
  fetch(`/api/sessions/${id}/events?since=${since}`).then(json)

/** Append a UI event of a kind some plugin accepts (e.g. "agent-loop.settings"). */
export const postEvent = (id, kind, payload) =>
  post(`/api/sessions/${id}/events`, { kind, payload })

/** Plugins that add tools or context, and whether each is on for a session (agent-loop). */
export const sessionPlugins = (id) => fetch(`/api/agent-loop/sessions/${id}/plugins`).then(json)

/** Switch plugins off for one session ({disabled: [ids]}; the latest wins). */
export const setSessionPlugins = (id, disabled) => postEvent(id, 'agent-loop.plugins', { disabled })

/** Fork a session at an event and return the new session id. */
export const forkSession = (id, at, title) =>
  post(`/api/sessions/${id}/fork`, { at, title }).then((j) => j.id)

/**
 * Send a user message ({text, images, settings, queue?}) and start the agent. Images are data URLs
 * or {blob, mime} refs of stored images. With `queue: true` a message sent during a run waits and
 * joins the run after its current tool step (-> {queued, id}).
 */
export const sendMessage = (id, body) => post(`/api/agent-loop/sessions/${id}/message`, body)

/** Take back a queued message (-> {ok, text}; 404 once the agent picked it up). */
export const unqueue = (id, qid) =>
  post(`/api/agent-loop/sessions/${id}/queue/${encodeURIComponent(qid)}`, undefined, 'DELETE')

/** Search all sessions' titles and messages (-> [{id, title, updated, hits:[{seq, kind, snippet}]}]). */
export const searchSessions = (q) =>
  fetch(`/api/ui-web/search?q=${encodeURIComponent(q)}`)
    .then(json)
    .then((j) => j.results)

/** Run the agent again without a new user message. */
export const wake = (id, settings) => post(`/api/agent-loop/sessions/${id}/wake`, { settings })

/** Cancel the agent's current run. */
export const stop = (id) => post(`/api/agent-loop/sessions/${id}/stop`, {})

/** Is the agent running in this session? */
export const agentStatus = (id) =>
  fetch(`/api/agent-loop/sessions/${id}/status`)
    .then(json)
    .catch(() => ({ running: false }))

/** Rough size of what the model sees, by part (-> {system, tools, summary, history, messages}). */
export const contextBreakdown = (id) => fetch(`/api/agent-loop/sessions/${id}/context`).then(json)

/** Summarize the older part of the chat now (-> {upto} or {skipped}). */
export const compact = (id, keep) =>
  post(`/api/agent-loop/sessions/${id}/compact`, keep ? { keep } : {})

/** Answer a pending tool approval ({granted, remember, reason, args?}); args = edited arguments. */
export const decide = (session, callId, body) =>
  post(`/api/approvals/${encodeURIComponent(callId)}`, { session, ...body })

/** Import old chats (localStorage or JSON export) as sessions. */
export const importChats = (conversations) => post('/api/ui-web/import', { conversations })

/** URL of a file the sandbox wrote (the cookie authenticates it; no token in the URL). */
export const fileUrl = (session, path) =>
  `/api/code-exec/file?session=${encodeURIComponent(session)}&path=${encodeURIComponent(path)}`

/** URL of a stored blob (an image attached to a message). */
export const blobUrl = (b) => `/api/blobs/${b.blob}?mime=${encodeURIComponent(b.mime)}`

/** URL of a session's live event stream (resumes after `since`). */
export const streamUrl = (id, since) => `/api/sessions/${id}/stream?since=${since}`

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
 * @param {string} type  SSE event name, e.g. "session"
 * @param {(e: MessageEvent) => void} fn
 * @returns {() => void} unsubscribe
 */
export function onGlobal(type, fn) {
  if (!shared.es) {
    shared.es = new EventSource(globalStreamUrl)
  }
  let set = shared.listeners.get(type)
  if (!set) {
    set = new Set()
    shared.listeners.set(type, set)
    shared.es.addEventListener(type, (e) => {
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
const shared = { es: null, listeners: new Map(), count: 0 }

/** Configuration editor data (GET /config). */
export const getConfig = () => fetch('/api/config').then(json)

/** Save a plugin's settings: `{values: {key: value|null}}` or `{config: {...}}`. */
export const savePluginConfig = (id, body) => post(`/api/config/plugins/${id}`, body, 'PUT')

/**
 * Approve, deny or revoke folders a plugin asks for:
 * `{approve: [{path, mode?}], deny: [{path}], revoke: [path] | 'all'}`. A denial mounts nothing; it
 * only stops the request modal from asking again.
 */
export const setPluginMounts = (id, body) => post(`/api/config/mounts/${id}`, body)

/** Tool calls waiting for approval in every session, oldest first (`{approvals: [...]}`). */
export const pendingApprovals = () => fetch('/api/approvals').then(json)

/** Folder access plugins ask for that is neither approved nor denied (`{plugins: [...]}`). */
export const accessRequests = () => fetch('/api/access-requests').then(json)

/** Enable or disable a plugin (applies after a restart). */
export const setPluginEnabled = (id, enabled, opts = {}) =>
  post('/api/config/enabled', { id, enabled, ...opts }, 'PUT')

/** What else changes when a plugin is switched: {enable, disable, problems, confirm}. */
export const planPluginEnabled = (id, enabled) =>
  fetch(`/api/config/plan?id=${encodeURIComponent(id)}&enabled=${enabled}`).then(json)

/** Edit the harness env file: `{set: {KEY: value}, unset: [KEY]}`. */
export const saveEnv = (body) => post('/api/config/env', body, 'PUT')
/** Choose the config/env file: `{config?, env?: path | null, copy?}`; used after a restart. */
export const saveLocations = (body) => post('/api/config/locations', body, 'PUT')
/** Plugins a chat can switch and the defaults for new chats (agent-loop). */
export const defaultSessionPlugins = () => fetch('/api/agent-loop/plugins').then(json)

/** Restart the kernel in-process (reload the page afterwards; the sign-in cookie stays valid). */
export const restartKernel = () => post('/api/config/restart', {})
/** Restart running sandbox containers (files kept); `{restarted: n}`. */
export const restartSandbox = () => post('/api/config/sandbox/restart', {})

/**
 * Upload a file into the session's sandbox workspace (sandbox-files; starts the container first).
 *
 * @param {string} id  session id
 * @param {File} file
 * @returns {Promise<{path: string, size: number, workdir: string}>}
 */
export const uploadFile = (id, file) =>
  fetch(`/api/sandbox-files/sessions/${id}/upload?name=${encodeURIComponent(file.name)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', ...REQUEST_HEADERS },
    body: file,
  }).then(json)
