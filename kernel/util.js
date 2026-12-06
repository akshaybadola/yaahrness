/**
 * Small helpers shared by the kernel and the plugins: env access, JSON over HTTP, path checks and a
 * tiny argument validator.
 *
 * Example:
 *   env('HOME')                         // trimmed process.env value, '' when unset
 *   num('15', 60)                       // 15  (fallback 60 when not a positive number)
 *   validateArgs({ required: ['q'] }, {})   // 'missing required argument "q"'
 */
import fs from 'node:fs'
import path from 'node:path'

/**
 * Read an environment variable, trimmed.
 *
 * @param {string} name
 * @returns {string} the value, or '' when unset
 */
export const env = (name) => (process.env[name] || '').trim()

/**
 * Parse a positive number, or fall back.
 *
 * @param {unknown} value
 * @param {number} fallback  used when value is not a positive number
 * @returns {number}
 * Example: num('x', 5) // 5
 */
export const num = (value, fallback) => (Number(value) > 0 ? Number(value) : fallback)

/**
 * Send a JSON response.
 *
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {object} body
 */
export const sendJson = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(body))
}

/**
 * Send an error response shaped `{ error: { message } }`.
 *
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {string} message
 */
export const fail = (res, status, message) => sendJson(res, status, { error: { message } })

/**
 * Read and parse a JSON request body.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {number} [limit]  maximum body size in bytes (default 64 MiB)
 * @returns {Promise<any>} parsed body ({} for an empty body)
 * @throws {Error} with `.status` 413 (too large) or 400 (invalid JSON)
 */
export async function readJson(req, limit = 64 * 1024 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) {
      throw Object.assign(new Error('Request body too large'), { status: 413 })
    }
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
  } catch {
    throw Object.assign(new Error('Body is not valid JSON'), { status: 400 })
  }
}

/**
 * Read a JSON file, returning a fallback when it is missing or invalid.
 *
 * @param {string} file
 * @param {any} fallback
 * @returns {any}
 */
export const readJsonFile = (file, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

/**
 * Is `target` equal to, or inside, `base`? (Both must be absolute, resolved paths.)
 *
 * @param {string} base
 * @param {string} target
 * @returns {boolean}
 * Example: within('/a/b', '/a/b/c.txt') // true;  within('/a/b', '/a/bc') // false
 */
export const within = (base, target) => target === base || target.startsWith(base + path.sep)

/**
 * Resolve `rel` under `base` and refuse anything that leaves it, symlinks included (realpath on
 * both sides). Throws when the result is outside `base` or does not exist.
 *
 * Example: containedDir('/p/notify', 'ui') -> '/p/notify/ui'; containedDir('/p/notify', '/etc') throws
 *
 * @param {string} base
 * @param {string} rel
 * @returns {string}  the real path
 */
export function containedDir(base, rel) {
  const root = fs.realpathSync(path.resolve(base))
  let abs
  try {
    abs = fs.realpathSync(path.resolve(root, String(rel ?? '')))
  } catch {
    throw new Error(`"${rel}" does not exist under the plugin folder`)
  }
  if (!within(root, abs)) {
    throw new Error(`"${rel}" is outside the plugin folder`)
  }
  return abs
}

/**
 * Validate tool arguments against a tiny JSON-schema subset (type, enum, required, properties).
 *
 * @param {object} schema  e.g. { required: ['q'], properties: { q: { type: 'string' } } }
 * @param {unknown} args
 * @returns {string | null} an error message, or null when the arguments are valid
 */
export function validateArgs(schema, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return 'arguments must be a JSON object'
  }
  const props = schema?.properties || {}
  for (const key of schema?.required || []) {
    if (args[key] === undefined) {
      return `missing required argument "${key}"`
    }
  }
  for (const [key, value] of Object.entries(args)) {
    const spec = props[key]
    if (!spec) {
      continue
    }
    if (spec.enum && !spec.enum.includes(value)) {
      return `"${key}" must be one of: ${spec.enum.join(', ')}`
    }
    const type = spec.type
    if (type === 'string' && typeof value !== 'string') {
      return `"${key}" must be a string`
    }
    if (type === 'integer' && !Number.isInteger(value)) {
      return `"${key}" must be an integer`
    }
    if (type === 'number' && typeof value !== 'number') {
      return `"${key}" must be a number`
    }
    if (type === 'boolean' && typeof value !== 'boolean') {
      return `"${key}" must be a boolean`
    }
    if (type === 'array' && !Array.isArray(value)) {
      return `"${key}" must be an array`
    }
    if (
      type === 'object' &&
      (typeof value !== 'object' || value === null || Array.isArray(value))
    ) {
      return `"${key}" must be an object`
    }
  }
  return null
}
