/**
 * Export chats as JSON or Markdown and parse imported files.
 *
 * Example:
 *   exportMarkdown({ title: 'Demo', messages: [{ role: 'user', content: 'hi' }] })  // downloads demo-<date>.md
 *   parseImport(jsonText, new Set(['existing-id']))   // [{ id, title, messages, updated }]
 */
import { uid } from './storage.ts'

/* eslint-disable @typescript-eslint/no-explicit-any -- imported files are untrusted JSON */

/** A message as exported (folded messages fit; imports are cleaned to this shape). */
export interface ExportMessage {
  id?: string
  role: string
  content?: string
  name?: string
  args?: Record<string, any> | null
  images?: string[]
  [k: string]: unknown
}

/** A conversation as exported and imported. */
export interface ExportConv {
  id: string
  title: string
  messages: ExportMessage[]
  updated: number
}

/** Today as YYYY-MM-DD (used in file names). */
const stamp = () => new Date().toISOString().slice(0, 10)

/**
 * File-name friendly version of a title.
 *
 * @returns lowercase letters, digits and dashes (max 40), or "chat"
 */
function slug(title: string): string {
  const cleaned = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40)
  return cleaned || 'chat'
}

/**
 * Offer text as a file download.
 *
 * @param name  file name
 * @param text  file content
 * @param type  MIME type
 */
function download(name: string, text: string, type: string) {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob([text], { type }))
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}

/**
 * Download conversations as one JSON file.
 *
 * @param name  file name (default chats-<date>.json)
 */
export function exportJson(convs: ExportConv[], name?: string) {
  const payload = {
    app: 'chat-ui',
    version: 1,
    exported: new Date().toISOString(),
    conversations: convs,
  }
  download(name || `chats-${stamp()}.json`, JSON.stringify(payload, null, 2), 'application/json')
}

/**
 * Render one message as Markdown.
 */
function messageToMarkdown(message: ExportMessage): string {
  if (message.role === 'tool') {
    const hasCode = typeof message.args?.code === 'string'
    const code = hasCode
      ? `\n\n\`\`\`${message.args?.language || ''}\n${message.args?.code}\n\`\`\``
      : ''
    return `### Tool: ${message.name}${code}\n\n\`\`\`text\n${message.content}\n\`\`\``
  }
  const images = message.images?.length ? `*[${message.images.length} image(s) attached]*\n\n` : ''
  const who = message.role === 'user' ? 'User' : 'Assistant'
  return `## ${who}\n\n${images}${message.content}`
}

/**
 * Download one conversation as a Markdown file.
 */
export function exportMarkdown(conv: Pick<ExportConv, 'title' | 'messages'>) {
  const body = conv.messages.map(messageToMarkdown).join('\n\n')
  download(`${slug(conv.title)}-${stamp()}.md`, `# ${conv.title}\n\n${body}\n`, 'text/markdown')
}

/** String fields copied unchanged from an imported message. */
const TEXT_FIELDS = ['reasoning', 'error', 'toolCallId', 'name', 'status', 'stdout', 'stderr']

/** Optional fields copied when present (not null/undefined). */
const VALUE_FIELDS = ['isError', 'exitCode', 'durationMs']

/**
 * Keep only the known fields of an imported message (drops anything unexpected).
 *
 * @param message  raw message from the file
 * @returns cleaned message
 */
function cleanMessage(message: any): ExportMessage {
  const images = Array.isArray(message.images)
    ? message.images.filter(
        (url: unknown) => typeof url === 'string' && url.startsWith('data:image/'),
      )
    : []
  const clean: ExportMessage = {
    id: message.id || uid(),
    role: message.role,
    content: message.content,
  }
  if (images.length) {
    clean.images = images
  }
  for (const key of TEXT_FIELDS) {
    if (typeof message[key] === 'string') {
      clean[key] = message[key]
    }
  }
  for (const key of ['toolCalls', 'thinkingBlocks', 'files']) {
    if (Array.isArray(message[key])) {
      clean[key] = message[key]
    }
  }
  if (message.args && typeof message.args === 'object') {
    clean.args = message.args
  }
  for (const key of VALUE_FIELDS) {
    if (message[key] !== undefined && message[key] !== null) {
      clean[key] = message[key]
    }
  }
  return clean
}

/**
 * Accepts the file written by exportJson (or a bare array of conversations).
 * Ids that collide with existing chats get fresh ones, so nothing is overwritten.
 *
 * @param text  file content
 * @param existingIds  ids already in use (updated with the new ones)
 * @throws {Error} when the file holds no valid conversation
 */
export function parseImport(text: string, existingIds: Set<string>): ExportConv[] {
  const parsed = JSON.parse(text)
  const list = Array.isArray(parsed) ? parsed : parsed?.conversations
  if (!Array.isArray(list)) {
    throw new Error('No conversations found in file')
  }
  const out: ExportConv[] = []
  for (const conv of list as any[]) {
    if (!conv || !Array.isArray(conv.messages)) {
      continue
    }
    const messages = conv.messages
      .filter(
        (m: any) =>
          m && ['user', 'assistant', 'tool'].includes(m.role) && typeof m.content === 'string',
      )
      .map(cleanMessage)
    const id = conv.id && !existingIds.has(String(conv.id)) ? String(conv.id) : uid()
    existingIds.add(id)
    out.push({
      id,
      title: String(conv.title || 'Imported chat').slice(0, 80),
      messages,
      updated: Number(conv.updated) || Date.now(),
    })
  }
  if (!out.length) {
    throw new Error('No valid conversations found')
  }
  return out
}
