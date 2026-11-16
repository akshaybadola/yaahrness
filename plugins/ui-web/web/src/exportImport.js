import { uid } from './storage.js'

const stamp = () => new Date().toISOString().slice(0, 10)
const slug = (t) =>
  t.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'chat'

function download(name, text, type) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([text], { type }))
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
}

export function exportJson(convs, name) {
  const payload = {
    app: 'chat-ui',
    version: 1,
    exported: new Date().toISOString(),
    conversations: convs,
  }
  download(name || `chats-${stamp()}.json`, JSON.stringify(payload, null, 2), 'application/json')
}

export function exportMarkdown(conv) {
  const body = conv.messages
    .map((m) => {
      if (m.role === 'tool') {
        const code = typeof m.args?.code === 'string' ? `\n\n\`\`\`${m.args.language || ''}\n${m.args.code}\n\`\`\`` : ''
        return `### Tool: ${m.name}${code}\n\n\`\`\`text\n${m.content}\n\`\`\``
      }
      const imgs = m.images?.length ? `*[${m.images.length} image(s) attached]*\n\n` : ''
      return `## ${m.role === 'user' ? 'User' : 'Assistant'}\n\n${imgs}${m.content}`
    })
    .join('\n\n')
  download(`${slug(conv.title)}-${stamp()}.md`, `# ${conv.title}\n\n${body}\n`, 'text/markdown')
}

// Accepts the file written by exportJson (or a bare array of conversations).
// Ids that collide with existing chats get fresh ones, so nothing is overwritten.
export function parseImport(text, existingIds) {
  const j = JSON.parse(text)
  const list = Array.isArray(j) ? j : j?.conversations
  if (!Array.isArray(list)) throw new Error('No conversations found in file')
  const out = []
  for (const c of list) {
    if (!c || !Array.isArray(c.messages)) continue
    const messages = c.messages
      .filter((m) => m && ['user', 'assistant', 'tool'].includes(m.role) && typeof m.content === 'string')
      .map((m) => {
        const images = Array.isArray(m.images) ? m.images.filter((u) => typeof u === 'string' && u.startsWith('data:image/')) : []
        const out = { id: m.id || uid(), role: m.role, content: m.content }
        if (images.length) out.images = images
        for (const k of ['reasoning', 'error', 'toolCallId', 'name', 'status', 'stdout', 'stderr']) if (typeof m[k] === 'string') out[k] = m[k]
        if (Array.isArray(m.toolCalls)) out.toolCalls = m.toolCalls
        if (Array.isArray(m.thinkingBlocks)) out.thinkingBlocks = m.thinkingBlocks
        if (Array.isArray(m.files)) out.files = m.files
        if (m.args && typeof m.args === 'object') out.args = m.args
        for (const k of ['isError', 'exitCode', 'durationMs']) if (m[k] !== undefined && m[k] !== null) out[k] = m[k]
        return out
      })
    const id = c.id && !existingIds.has(String(c.id)) ? String(c.id) : uid()
    existingIds.add(id)
    out.push({
      id,
      title: String(c.title || 'Imported chat').slice(0, 80),
      messages,
      updated: Number(c.updated) || Date.now(),
    })
  }
  if (!out.length) throw new Error('No valid conversations found')
  return out
}
