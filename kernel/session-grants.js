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

export class SessionGrants {
  /**
   * @param {string} dir  folder of the file (created 0700 on first write)
   * @param {{warn: Function}} [log]
   */
  constructor(dir, log) {
    this.file = path.join(dir, 'session-grants.json')
    this.log = log
    /** @type {Map<string, Map<string, {ts: number}>>} plugin id -> session id -> entry */
    this.grants = new Map()
    this.load()
  }

  /** Read the file; a missing file is empty, a broken one is reported and ignored. */
  load() {
    let raw
    try {
      raw = fs.readFileSync(this.file, 'utf8')
    } catch (e) {
      if (e.code !== 'ENOENT') {
        this.log?.warn(`session grants not read (${this.file}): ${e.message}`)
      }
      return
    }
    try {
      const j = JSON.parse(raw)
      for (const [plugin, sessions] of Object.entries(j?.grants || {})) {
        this.grants.set(plugin, new Map(Object.entries(sessions || {})))
      }
    } catch (e) {
      this.log?.warn(`session grants ignored: ${this.file} is not valid JSON (${e.message})`)
    }
  }

  /** Write the whole file (tmp + rename, 0600). */
  save() {
    const grants = {}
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

  /**
   * @param {string} plugin
   * @param {string} session
   * @returns {boolean}
   */
  has(plugin, session) {
    return Boolean(this.grants.get(plugin)?.has(session))
  }

  /**
   * Record that the user pointed `plugin` at `session`.
   *
   * @param {string} plugin
   * @param {string} session
   * @returns {boolean}  true when the entry is new (and was written)
   */
  add(plugin, session) {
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
   *
   * @param {string} plugin
   * @param {string} session
   * @returns {boolean}  true when there was one
   */
  revoke(plugin, session) {
    const ok = Boolean(this.grants.get(plugin)?.delete(session))
    if (ok) {
      this.persist()
    }
    return ok
  }

  /**
   * Drop every plugin's grant for a deleted session.
   *
   * @param {string} session
   */
  dropSession(session) {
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
   *
   * @param {string} plugin
   * @returns {{session: string, ts: number}[]}
   */
  list(plugin) {
    return [...(this.grants.get(plugin) || new Map())]
      .map(([session, e]) => ({ session, ts: e.ts }))
      .sort((a, b) => b.ts - a.ts)
  }

  /** save(), reporting a failure instead of throwing (a grant then lasts for this run only). */
  persist() {
    try {
      this.save()
    } catch (e) {
      this.log?.warn(`session grants not saved (${this.file}): ${e.message}`)
    }
  }
}
