// Browser-side client for the kernel API (docs/KERNEL_HTTP_API.md) and the plugins this UI uses.
let token = ''
const json = async (res) => {
  if (!res.ok || !(res.headers.get('content-type') || '').includes('json')) {
    let msg = ''
    try { msg = (await res.json()).error?.message } catch {}
    throw new Error(msg || `${res.status} ${res.statusText}`)
  }
  return res.json()
}
const post = (url, body, method = 'POST') =>
  fetch(url, { method, headers: { 'Content-Type': 'application/json', 'x-harness-token': token }, body: body === undefined ? undefined : JSON.stringify(body) }).then(json)

export async function hello() {
  const res = await fetch('/api/hello').catch(() => null)
  if (!res || !res.ok || !(res.headers.get('content-type') || '').includes('json')) throw new Error('Cannot reach /api/hello — start the app with `npm run dev`, `npm run preview` or `npm start`.')
  const h = await res.json()
  token = h.token
  return h
}
export const getToken = () => token
export const llmConfig = () => fetch('/api/llm/config').then(json)
export const sandboxHealth = () => fetch('/api/code-exec/health').then(json)
export const contributions = (point) => fetch(`/api/contributions?point=${encodeURIComponent(point)}`).then(json).then((j) => j.contributions)

export const listSessions = () => fetch('/api/sessions').then(json).then((j) => j.sessions)
export const createSession = (title) => post('/api/sessions', { title }).then((j) => j.id)
export const deleteSession = (id) => post(`/api/sessions/${id}`, undefined, 'DELETE')
export const renameSession = (id, title) => post(`/api/sessions/${id}/title`, { title })
export const getEvents = (id, since = 0) => fetch(`/api/sessions/${id}/events?since=${since}`).then(json)
export const forkSession = (id, at, title) => post(`/api/sessions/${id}/fork`, { at, title }).then((j) => j.id)
export const sendMessage = (id, body) => post(`/api/agent-loop/sessions/${id}/message`, body)
export const wake = (id, settings) => post(`/api/agent-loop/sessions/${id}/wake`, { settings })
export const stop = (id) => post(`/api/agent-loop/sessions/${id}/stop`, {})
export const agentStatus = (id) => fetch(`/api/agent-loop/sessions/${id}/status`).then(json).catch(() => ({ running: false }))
export const decide = (session, callId, body) => post(`/api/approvals/${encodeURIComponent(callId)}`, { session, ...body })
export const importChats = (conversations) => post('/api/ui-web/import', { conversations })

export const fileUrl = (session, path) =>
  `/api/code-exec/file?session=${encodeURIComponent(session)}&path=${encodeURIComponent(path)}&token=${encodeURIComponent(token)}`
export const blobUrl = (b) => `/api/blobs/${b.blob}?mime=${encodeURIComponent(b.mime)}&token=${encodeURIComponent(token)}`
export const streamUrl = (id, since) => `/api/sessions/${id}/stream?since=${since}`
export const globalStreamUrl = '/api/stream'
