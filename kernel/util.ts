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
import type { IncomingMessage, ServerResponse } from 'node:http'

/** A JSON Schema subset tools declare for their arguments. */
export interface ArgsSchema {
  required?: string[]
  properties?: Record<string, { type?: string; enum?: unknown[] } | undefined>
  [k: string]: unknown
}

/**
 * Read an environment variable, trimmed.
 */
export const env = (name: string): string => (process.env[name] || '').trim()

/**
 * Parse a positive number, or fall back.
 *
 * Example: num('x', 5) // 5
 */
export const num = <T>(value: unknown, fallback: T): number | T =>
  Number(value) > 0 ? Number(value) : fallback

/**
 * Send a JSON response.
 */
export const sendJson = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(body))
}

/**
 * Send an error response shaped `{ error: { message } }`.
 */
export const fail = (res: ServerResponse, status: number, message: string): void =>
  sendJson(res, status, { error: { message } })

/**
 * Read and parse a JSON request body.
 *
 * @throws {Error} with `.status` 413 (too large) or 400 (invalid JSON)
 */
export async function readJson(
  req: IncomingMessage | AsyncIterable<Buffer>,
  limit: number = 64 * 1024 * 1024,
): Promise<any> {
  const chunks: Buffer[] = []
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
 */
export const readJsonFile = <T>(file: string, fallback: T): any => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback // ignore: missing or broken file means "use the fallback" (callers rely on it)
  }
}

/**
 * Is `target` equal to, or inside, `base`? (Both must be absolute, resolved paths.)
 *
 * Example: within('/a/b', '/a/b/c.txt') // true;  within('/a/b', '/a/bc') // false
 */
export const within = (base: string, target: string): boolean =>
  target === base || target.startsWith(base + path.sep)

/**
 * Resolve `rel` under `base` and refuse anything that leaves it, symlinks included (realpath on
 * both sides). Throws when the result is outside `base` or does not exist.
 *
 * Example: containedDir('/p/notify', 'ui') -> '/p/notify/ui'; containedDir('/p/notify', '/etc') throws
 */
export function containedDir(base: string, rel: unknown): string {
  const root = fs.realpathSync(path.resolve(base))
  let abs: string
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
 */
export function validateArgs(schema: ArgsSchema | null | undefined, args: unknown): string | null {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return 'arguments must be a JSON object'
  }
  const a = args as Record<string, unknown>
  const props = schema?.properties || {}
  for (const key of schema?.required || []) {
    if (a[key] === undefined) {
      return `missing required argument "${key}"`
    }
  }
  for (const [key, value] of Object.entries(a)) {
    const spec = Object.hasOwn(props, key) ? props[key] : undefined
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
