/**
 * Sessions the user pointed a plugin at (kernel/index.js `sessionAccess`), kept across restarts.
 *
 * A signed-in request to a plugin's route that names a session in its path or query is the user
 * choosing that session for the plugin (sandbox-console opening a terminal on a chat). The kernel
 * records the pair here, is the only writer, drops a session's entries when it is deleted, and
 * lets the user revoke one (`DELETE /api/plugins/:id/session-grants/:session`). Everything else a
 * plugin reaches is derived from the session log or held in memory for the run.
 *
 * File: `<home>/state/session-grants.json`, mode 0600, rewritten atomically:
 *   {"version": 1, "grants": {"sandbox-console": {"mx8f…": {"ts": 1765000000000}}}}
 *
 * Example:
 *   const g = new SessionGrants(path.join(home, 'state'), log)
 *   g.add('sandbox-console', 's1')   // true when new
 *   g.has('sandbox-console', 's1')   // true
 *   g.dropSession('s1')
 */
import fs from 'node:fs'
import path from 'node:path'

/** Ids accepted from the file (a hand edit must not smuggle in odd keys). */
const ID = /^[A-Za-z0-9._-]{1,64}$/

interface Entry {
  ts: number
}

/** `code` and `message` of any thrown value, for the log. */
const errInfo = (e: unknown): { code?: string | undefined; message: string } =>
  e instanceof Error
    ? { code: (e as NodeJS.ErrnoException).code, message: e.message }
    : { message: String(e) }

export class SessionGrants {
  readonly file: string
  readonly log: { warn(msg: string): void } | undefined
  /** plugin id -> session id -> entry */
  readonly grants = new Map<string, Map<string, Entry>>()

  /**
   * @param dir  folder of the file (created 0700 on first write)
   */
  constructor(dir: string, log?: { warn(msg: string): void }) {
    this.file = path.join(dir, 'session-grants.json')
    this.log = log
    this.load()
  }

  /** Read the file; a missing file is empty, a broken one is reported and ignored. */
  load(): void {
    let raw: string
    try {
      raw = fs.readFileSync(this.file, 'utf8')
    } catch (e) {
      const { code, message } = errInfo(e)
      if (code !== 'ENOENT') {
        this.log?.warn(`session grants not read (${this.file}): ${message}`)
      }
      return
    }
    let j: unknown
    try {
      j = JSON.parse(raw)
    } catch (e) {
      this.log?.warn(
        `session grants ignored: ${this.file} is not valid JSON (${errInfo(e).message})`,
      )
      return
    }
    const grants = j && typeof j === 'object' ? (j as { grants?: unknown }).grants : undefined
    if (!grants || typeof grants !== 'object') {
      return
    }
    let dropped = 0
    for (const [plugin, sessions] of Object.entries(grants)) {
      if (!ID.test(plugin) || !sessions || typeof sessions !== 'object') {
        dropped++
        continue
      }
      const m = new Map<string, Entry>()
      for (const [session, e] of Object.entries(sessions)) {
        const ts = e && typeof e === 'object' ? (e as { ts?: unknown }).ts : undefined
        if (ID.test(session) && typeof ts === 'number' && Number.isFinite(ts)) {
          m.set(session, { ts })
        } else {
          dropped++
        }
      }
      this.grants.set(plugin, m)
    }
    if (dropped) {
      this.log?.warn(
        `session grants: ${dropped} malformed entr${dropped === 1 ? 'y' : 'ies'} in ${this.file} ignored`,
      )
    }
  }

  /** Write the whole file (tmp + rename, 0600). */
  save(): void {
    const grants: Record<string, Record<string, Entry>> = {}
    for (const [plugin, sessions] of this.grants) {
      if (sessions.size) {
        grants[plugin] = Object.fromEntries(sessions)
      }
    }
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
    const tmp = `${this.file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, grants }, null, 1) + '\n', { mode: 0o600 })
    fs.renameSync(tmp, this.file)
  }

  /** Did the user point this plugin at this session (a remembered grant)? */
  has(plugin: string, session: string): boolean {
    return Boolean(this.grants.get(plugin)?.has(session))
  }

  /**
   * Record that the user pointed `plugin` at `session`.
   */
  add(plugin: string, session: string): boolean {
    if (this.has(plugin, session)) {
      return false
    }
    let m = this.grants.get(plugin)
    if (!m) {
      m = new Map()
      this.grants.set(plugin, m)
    }
    m.set(session, { ts: Date.now() })
    this.persist()
    return true
  }

  /**
   * Revoke one grant.
   */
  revoke(plugin: string, session: string): boolean {
    const ok = Boolean(this.grants.get(plugin)?.delete(session))
    if (ok) {
      this.persist()
    }
    return ok
  }

  /**
   * Drop every plugin's grant for a deleted session.
   */
  dropSession(session: string): void {
    let changed = false
    for (const m of this.grants.values()) {
      changed = m.delete(session) || changed
    }
    if (changed) {
      this.persist()
    }
  }

  /**
   * One plugin's grants, newest first.
   */
  list(plugin: string): Array<{ session: string; ts: number }> {
    return [...(this.grants.get(plugin) || new Map())]
      .map(([session, e]) => ({ session, ts: e.ts }))
      .sort((a, b) => b.ts - a.ts)
  }

  /** save(), reporting a failure instead of throwing (a grant then lasts for this run only). */
  persist(): void {
    try {
      this.save()
    } catch (e) {
      this.log?.warn(`session grants not saved (${this.file}): ${errInfo(e).message}`)
    }
  }
}
