import fs from 'node:fs'
import path from 'node:path'
export const env = (n) => (process.env[n] || '').trim()
export const num = (v, d) => (Number(v) > 0 ? Number(v) : d)
export const sendJson = (res, status, obj) => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(obj))
}
export const fail = (res, status, message) => sendJson(res, status, { error: { message } })
export async function readJson(req, limit = 64 * 1024 * 1024) {
  const chunks = []
  let size = 0
  for await (const c of req) {
    size += c.length
    if (size > limit) throw Object.assign(new Error('Request body too large'), { status: 413 })
    chunks.push(c)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { throw Object.assign(new Error('Body is not valid JSON'), { status: 400 }) }
}
export const readJsonFile = (p, fallback) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return fallback } }
export const within = (base, target) => target === base || target.startsWith(base + path.sep)

// Tiny JSON-schema subset used for tool arguments: type, enum, required, properties.
export function validateArgs(schema, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return 'arguments must be a JSON object'
  const props = schema?.properties || {}
  for (const k of schema?.required || []) if (args[k] === undefined) return `missing required argument "${k}"`
  for (const [k, v] of Object.entries(args)) {
    const s = props[k]
    if (!s) continue
    if (s.enum && !s.enum.includes(v)) return `"${k}" must be one of: ${s.enum.join(', ')}`
    const t = s.type
    if (t === 'string' && typeof v !== 'string') return `"${k}" must be a string`
    if (t === 'integer' && !Number.isInteger(v)) return `"${k}" must be an integer`
    if (t === 'number' && typeof v !== 'number') return `"${k}" must be a number`
    if (t === 'boolean' && typeof v !== 'boolean') return `"${k}" must be a boolean`
    if (t === 'array' && !Array.isArray(v)) return `"${k}" must be an array`
    if (t === 'object' && (typeof v !== 'object' || v === null || Array.isArray(v))) return `"${k}" must be an object`
  }
  return null
}
