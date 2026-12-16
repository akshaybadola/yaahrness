/**
 * The workspace file: `<data dir>/workspaces.json`, written atomically with mode 0600.
 *
 * Example:
 *   const store = createStore('/home/me/.harness/plugins/workspace')
 *   store.put('myproject', { title: 'myproject', sections: { 'sandbox-podman': { mounts: [] } } })
 *   store.get('myproject')?.sections   // { 'sandbox-podman': { mounts: [] } }
 */
import fs from 'node:fs'
import path from 'node:path'

/** Workspace ids: lower case letters, digits, `-` and `_`. */
export const ID_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/
/** Plugin ids as section keys. */
export const PLUGIN_RE = /^[a-z][a-z0-9_-]{0,63}$/
/** Most workspaces, and the largest file (bytes) the store accepts. */
const MAX_WORKSPACES = 200
const MAX_BYTES = 1024 * 1024

/** One saved workspace. */
export interface Workspace {
  title: string
  /** ms since the epoch of the last save */
  updated: number
  /** plugin id -> that plugin's section (validated by the plugin when it registers) */
  sections: Record<string, unknown>
}

export interface Store {
  list(): Array<[string, Workspace]>
  get(id: string): Workspace | null
  put(id: string, w: { title?: string; sections: Record<string, unknown> }): Workspace
  delete(id: string): boolean
  /** The workspace new chats start with, or null (also null when it was deleted). */
  getDefault(): string | null
  /** Set it (a saved workspace id) or clear it (null). */
  setDefault(id: string | null): void
}

/** Is it a plain object? */
const isObj = (x: unknown): x is Record<string, unknown> =>
  !!x && typeof x === 'object' && !Array.isArray(x)

/**
 * Check a workspace id.
 *
 * @throws {Error} when it is not `a-z0-9_-`, 1-40 characters, starting with a letter or digit
 */
export function checkId(id: unknown): string {
  if (typeof id !== 'string' || !ID_RE.test(id)) {
    throw new Error(
      'workspace id: lower case letters, digits, - and _ (1-40, not starting with - or _)',
    )
  }
  return id
}

/** Open the store (a missing or unreadable file is an empty store; a bad file is kept as `.bad`). */
export function createStore(dir: string, warn: (msg: string) => void = () => {}): Store {
  const file = path.join(dir, 'workspaces.json')
  let data = new Map<string, Workspace>()
  let dflt: string | null = null

  /** Read the file into `data`. */
  const load = () => {
    let raw: string
    try {
      raw = fs.readFileSync(file, 'utf8')
    } catch {
      return
    }
    try {
      const j: unknown = JSON.parse(raw)
      const ws = isObj(j) && isObj(j['workspaces']) ? j['workspaces'] : null
      if (!ws) {
        throw new Error('no "workspaces" object')
      }
      const d = isObj(j) ? j['default'] : null
      if (typeof d === 'string' && ID_RE.test(d)) {
        dflt = d
      }
      for (const [id, w] of Object.entries(ws)) {
        if (!ID_RE.test(id) || !isObj(w) || !isObj(w['sections'])) {
          warn(`workspace "${id}" in ${file} is malformed and ignored`)
          continue
        }
        const sections: Record<string, unknown> = {}
        for (const [plugin, v] of Object.entries(w['sections'])) {
          if (PLUGIN_RE.test(plugin)) {
            sections[plugin] = v
          }
        }
        data.set(id, {
          title: String(w['title'] ?? id).slice(0, 80),
          updated: Number(w['updated']) || 0,
          sections,
        })
      }
    } catch (e) {
      warn(`${file} is not a workspace file (${(e as Error).message}); kept as workspaces.json.bad`)
      try {
        fs.renameSync(file, file + '.bad')
      } catch {
        // ignore: the next save replaces it
      }
      data = new Map()
      dflt = null
    }
  }
  load()

  /** Write the file (tmp + rename, 0600). */
  const save = () => {
    const body = JSON.stringify(
      { version: 1, ...(dflt ? { default: dflt } : {}), workspaces: Object.fromEntries(data) },
      null,
      2,
    )
    if (body.length > MAX_BYTES) {
      throw new Error(`workspaces are over ${MAX_BYTES / 1024} KB in total`)
    }
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, body + '\n', { mode: 0o600 })
    fs.renameSync(tmp, file)
  }

  return {
    list: () => [...data].sort((a, b) => a[0].localeCompare(b[0])),
    get: (id) => data.get(id) ?? null,
    /** Save a workspace (the file is written before the change counts). */
    put(id, w) {
      checkId(id)
      if (!data.has(id) && data.size >= MAX_WORKSPACES) {
        throw new Error(`at most ${MAX_WORKSPACES} workspaces`)
      }
      const prev = data.get(id)
      const next: Workspace = {
        title: String(w.title ?? prev?.title ?? id).slice(0, 80) || id,
        updated: Date.now(),
        sections: w.sections,
      }
      data.set(id, next)
      try {
        save()
      } catch (e) {
        if (prev) {
          data.set(id, prev)
        } else {
          data.delete(id)
        }
        throw e
      }
      return next
    },
    /** Delete a workspace. */
    delete(id) {
      const prev = data.get(id)
      if (!prev) {
        return false
      }
      const wasDefault = dflt === id
      data.delete(id)
      if (wasDefault) {
        dflt = null
      }
      try {
        save()
      } catch (e) {
        data.set(id, prev)
        if (wasDefault) {
          dflt = id
        }
        throw e
      }
      return true
    },
    /** The default workspace, if it still exists. */
    getDefault: () => (dflt && data.has(dflt) ? dflt : null),
    /** Set or clear the default workspace (the file is written before the change counts). */
    setDefault(id) {
      if (id !== null && !data.has(checkId(id))) {
        throw new Error(`no workspace "${id}"`)
      }
      const prev = dflt
      dflt = id
      try {
        save()
      } catch (e) {
        dflt = prev
        throw e
      }
    },
  }
}
