/**
 * Append-only JSONL session log plus a content-addressed blob store. This is the ONLY durable
 * state of the kernel: context, replay, forking, audit and the UI are all reads of these files.
 *
 * Example:
 *   const store = new SessionStore({ dir: 'harness-data/sessions' })
 *   const session = store.create({ title: 'Demo' })
 *   session.append('user_message', { text: 'hi' }, { actor: 'user' })   // one fsync'd JSON line
 *   const fork = store.fork(session.id, 2)                              // new branch, nothing copied
 *   const sha = new Blobs('harness-data/blobs').put('large output')     // sha256 hex
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'

// the one definition of a trusted grant lives in the SDK (shared with approvals and guard)
export { isTrustedGrant } from '../sdk/grants.ts'

/** One stored event: a line of a session's .jsonl file. */
export interface StoredEvent {
  seq: number
  ts: number
  session: string
  kind: string
  payload: Record<string, unknown>
  parent: number | null
  actor: string
  /** the plugin whose API call wrote it (kernel-stamped); absent: the kernel wrote it */
  origin?: string
  v: number
}

/** Where a fork branches off its parent. */
export interface ForkPoint {
  parent: string
  at: number
}

export interface SessionSummary {
  id: string
  title: string
  created: number
  updated: number
  lastSeq: number
  fork: ForkPoint | null
}

/** A non-empty string, else undefined. */
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)
/** A session header's `fork` field when it is well-formed, else null. */
const asFork = (v: unknown): ForkPoint | null =>
  v &&
  typeof v === 'object' &&
  typeof (v as ForkPoint).parent === 'string' &&
  typeof (v as ForkPoint).at === 'number'
    ? { parent: (v as ForkPoint).parent, at: (v as ForkPoint).at }
    : null

/** Valid session ids (also used as file names, so no path characters). */
export const ID_RE = /^[A-Za-z0-9_-]{1,64}$/
/** Valid blob ids: a lowercase sha256 hex digest. */
export const SHA_RE = /^[a-f0-9]{64}$/
/** Value of the `v` field written on every event. */
export const LOG_VERSION = 1
/**
 * Create a new session id: time (base 36) plus 10 random hex characters.
 */
export const newId = (): string => Date.now().toString(36) + crypto.randomBytes(5).toString('hex')

/** Content-addressed blob store: large payloads live here, the log only holds their sha256. */
export interface BlobWriter {
  write(buf: Buffer): void
  commit(): string
  abort(): void
  size: number
}

export class Blobs {
  readonly dir: string
  /**
   * @param dir  directory for the blob files (created if missing)
   */
  constructor(dir: string) {
    this.dir = dir
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  }
  /**
   * File path of a blob.
   *
   * @throws {Error} when the id is not a sha256 hex string
   */
  path(sha: string): string {
    if (!SHA_RE.test(sha)) {
      throw new Error('invalid blob id')
    }
    return path.join(this.dir, sha)
  }
  /**
   * Store data (idempotent) and return its id.
   */
  put(data: Buffer | string): string {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8')
    const sha = crypto.createHash('sha256').update(buf).digest('hex')
    const p = this.path(sha)
    if (!fs.existsSync(p)) {
      // unique temporary name, created 0600 and never through an existing file (review §11)
      const tmp = path.join(this.dir, `.put-${crypto.randomBytes(8).toString('hex')}`)
      fs.writeFileSync(tmp, buf, { mode: 0o600, flag: 'wx' })
      fs.renameSync(tmp, p)
    }
    return sha
  }
  /**
   * Stream data into the store: `write()` chunks, then `commit()` for the id (or `abort()`).
   * The bytes go to a temporary file and are hashed as they arrive, so large files never sit in
   * memory.
   *
   * Example:
   *   const w = blobs.writer()
   *   w.write(Buffer.from('he')); w.write(Buffer.from('llo'))
   *   w.commit()   // same id as blobs.put('hello')
   */
  writer({ maxBytes = Infinity }: { maxBytes?: number } = {}): BlobWriter {
    const tmp = path.join(this.dir, `.upload-${crypto.randomBytes(8).toString('hex')}`)
    const fd = fs.openSync(tmp, 'wx', 0o600)
    const hash = crypto.createHash('sha256')
    let open = true
    const w: BlobWriter = {
      size: 0,
      /** Append one chunk. */
      write: (buf: Buffer) => {
        if (!open) {
          throw new Error('blob upload is closed')
        }
        if (w.size + buf.length > maxBytes) {
          w.abort()
          throw new Error(`blob larger than ${maxBytes} bytes`)
        }
        fs.writeSync(fd, buf)
        hash.update(buf)
        w.size += buf.length
      },
      /** Finish: move the file into place and return its sha256. */
      commit: () => {
        if (!open) {
          throw new Error('blob upload is closed')
        }
        open = false
        fs.closeSync(fd)
        const sha = hash.digest('hex')
        const p = this.path(sha)
        if (fs.existsSync(p)) {
          fs.rmSync(tmp, { force: true })
        } else {
          fs.renameSync(tmp, p)
        }
        return sha
      },
      /** Drop the partial upload. */
      abort: () => {
        if (open) {
          open = false
          fs.closeSync(fd)
          fs.rmSync(tmp, { force: true })
        }
      },
    }
    return w
  }
  /**
   * Does the blob exist?
   */
  has(sha: string): boolean {
    return SHA_RE.test(sha) && fs.existsSync(this.path(sha))
  }
  /**
   * Read a blob.
   */
  get(sha: string): Buffer {
    return fs.readFileSync(this.path(sha))
  }
  /**
   * Read a blob as UTF-8 text.
   */
  getText(sha: string): string {
    return this.get(sha).toString('utf8')
  }
  /**
   * Store the bytes of a base64 data URL.
   *
   * @throws {Error} when the URL is not a base64 data URL
   */
  putDataUrl(url: string): { blob: string; mime: string } {
    const m = /^data:([\w/+.-]+);base64,(.*)$/s.exec(String(url))
    if (!m || m[1] === undefined || m[2] === undefined) {
      throw new Error('not a base64 data URL')
    }
    return { blob: this.put(Buffer.from(m[2], 'base64')), mime: m[1] }
  }
  /**
   * Rebuild a data URL from a stored blob.
   */
  getDataUrl({ blob, mime }: { blob: string; mime: string }): string {
    return `data:${mime};base64,${this.get(blob).toString('base64')}`
  }
}

/** One session: an append-only list of events backed by a JSONL file. */
export class Session {
  readonly store: SessionStore
  readonly id: string
  file: string
  /** own events only (a fork's inherited prefix is read from the parent) */
  readonly events: StoredEvent[] = []
  fd: number | null = null
  /** the `session` event (first line), null until written or loaded */
  header: StoredEvent | null = null
  /** fork point of a session being created (numbers its header before the header exists) */
  private forkHint: ForkPoint | null = null

  /**
   * @param store  owner (receives an 'event' for every append)
   * @param file  path of the .jsonl file
   */
  constructor(store: SessionStore, id: string, file: string, forkHint: ForkPoint | null = null) {
    this.store = store
    this.id = id
    this.file = file
    this.forkHint = forkHint
  }
  /**
   * Load the existing events from disk (a torn last line is ignored).
   */
  _load(): this {
    const text = fs.existsSync(this.file) ? fs.readFileSync(this.file, 'utf8') : ''
    for (const line of text.split('\n')) {
      if (!line.trim()) {
        continue
      }
      try {
        this.events.push(JSON.parse(line) as StoredEvent)
      } catch {
        /* torn last line after a crash: ignore */
      }
    }
    this.header = this.events[0]?.kind === 'session' ? this.events[0] : null
    return this
  }
  /** Sequence number of the newest event (0 when empty). */
  get lastSeq(): number {
    return this.events.at(-1)?.seq ?? 0
  }
  /** `{parent, at}` when this session is a fork, otherwise null. */
  get fork(): ForkPoint | null {
    return asFork(this.header?.payload?.['fork']) ?? this.forkHint
  }
  /** Current title: the newest `meta` event with a title, else the header's, else "New chat". */
  get title(): string {
    for (let i = this.events.length - 1; i >= 0; i--) {
      const e = this.events[i]
      const t = e?.kind === 'meta' ? str(e.payload?.['title']) : undefined
      if (t) {
        return t
      }
    }
    return str(this.header?.payload?.['title']) || 'New chat'
  }
  /**
   * A feed: a session plugins write to (event streams, notifications), not a chat. The newest
   * `meta` event with a boolean `feed` decides, else the header's (`create({meta: {feed: true}})`).
   */
  get feed(): boolean {
    for (let i = this.events.length - 1; i >= 0; i--) {
      const e = this.events[i]
      const f = e?.kind === 'meta' ? e.payload?.['feed'] : undefined
      if (typeof f === 'boolean') {
        return f
      }
    }
    return this.header?.payload?.['feed'] === true
  }

  /**
   * Append one event: a single line, written and fsync'd, never rewritten.
   */
  append(
    kind: string,
    payload: object = {},
    { actor = 'system', origin }: { actor?: string; origin?: string | undefined } = {},
  ): StoredEvent {
    if (typeof kind !== 'string' || !/^[a-z][\w.:-]{0,47}$/i.test(kind)) {
      throw new Error(`invalid event kind "${kind}"`)
    }
    const prev = this.events.at(-1)
    const ev: StoredEvent = {
      seq: (prev?.seq ?? (this.fork ? this.fork.at : 0)) + 1,
      ts: Date.now() / 1000,
      session: this.id,
      kind,
      payload: payload as Record<string, unknown>,
      parent: prev?.seq ?? (this.fork ? this.fork.at : null),
      actor,
      // the plugin that wrote it (stamped by the kernel); absent: the kernel wrote it
      ...(origin ? { origin } : {}),
      v: LOG_VERSION,
    }
    if (this.fd === null) {
      this.fd = fs.openSync(this.file, 'a', 0o600)
      // a crash can leave a torn last line without "\n": terminate it so our line starts fresh
      const size = fs.fstatSync(this.fd).size
      if (size > 0) {
        const last = Buffer.alloc(1)
        const reader = fs.openSync(this.file, 'r')
        try {
          fs.readSync(reader, last, 0, 1, size - 1)
        } finally {
          fs.closeSync(reader)
        }
        if (last[0] !== 10) {
          fs.writeSync(this.fd, '\n')
        }
      }
    }
    fs.writeSync(this.fd, JSON.stringify(ev) + '\n')
    fs.fsyncSync(this.fd)
    this.events.push(ev)
    if (kind === 'session' && !this.header) {
      this.header = ev
    }
    this.store.emit('event', ev)
    return ev
  }
  /**
   * Own events after a sequence number, optionally filtered by kind.
   */
  read({ since = 0, kinds }: { since?: number; kinds?: string[] | undefined } = {}): StoredEvent[] {
    return this.events.filter((e) => e.seq > since && (!kinds || kinds.includes(e.kind)))
  }
  /**
   * Events as seen along this branch: the parent's events up to the fork point, then our own.
   */
  readAll(until: number = Infinity): StoredEvent[] {
    const own = this.events.filter((e) => e.seq <= until)
    if (!this.fork) {
      return own
    }
    const parent = this.store.open(this.fork.parent)
    const prefix = parent ? parent.readAll(Math.min(this.fork.at, until)) : []
    return [...prefix, ...own.filter((e) => e.kind !== 'session' || !prefix.length)]
  }
  /**
   * Newest event of a kind (searching the parent's prefix for forks).
   */
  latest(kind: string): StoredEvent | null {
    for (let i = this.events.length - 1; i >= 0; i--) {
      const e = this.events[i]
      if (e?.kind === kind) {
        return e
      }
    }
    return this.fork
      ? this.readAll()
          .reverse()
          .find((e) => e.kind === kind) || null
      : null
  }
  /** Close the file handle (it is reopened by the next append). */
  close(): void {
    if (this.fd !== null) {
      fs.closeSync(this.fd)
      this.fd = null
    }
  }
}

/** All sessions of a kernel. Emits `event` for every appended event of every session. */
export class SessionStore extends EventEmitter {
  readonly dir: string
  readonly sessions = new Map<string, Session>()

  /**
   * @param options  directory holding one <id>.jsonl per session
   */
  constructor({ dir }: { dir: string }) {
    super()
    this.setMaxListeners(0)
    this.dir = dir
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    for (const f of fs.readdirSync(dir)) {
      const id = f.replace(/\.jsonl$/, '')
      if (f.endsWith('.jsonl') && ID_RE.test(id)) {
        this.sessions.set(id, new Session(this, id, path.join(dir, f))._load())
      }
    }
  }
  /**
   * Create a session (writes its `session` header event).
   */
  create({
    id = newId(),
    title = 'New chat',
    meta = {},
    actor = 'system',
  }: { id?: string; title?: string; meta?: object; actor?: string } = {}): Session {
    if (!ID_RE.test(id)) {
      throw new Error('invalid session id')
    }
    if (this.sessions.has(id)) {
      throw new Error(`session "${id}" exists`)
    }
    const s = new Session(this, id, path.join(this.dir, id + '.jsonl'))
    this.sessions.set(id, s)
    s.append('session', { title, ...meta }, { actor })
    return s
  }
  /**
   * Find a session.
   */
  open(id: unknown): Session | null {
    return this.sessions.get(String(id)) || null
  }
  /**
   * Fork = a new file whose header points at (parent, seq). Nothing is copied.
   */
  fork(
    id: string,
    at: number,
    { title, actor = 'user' }: { title?: string | undefined; actor?: string } = {},
  ): Session {
    const parent = this.open(id)
    if (!parent) {
      throw new Error('no such session')
    }
    const upto = parent.readAll().filter((e) => e.seq <= at)
    if (!upto.length) {
      throw new Error('fork point is before the first event')
    }
    const newSeq = upto[upto.length - 1]!.seq
    const sid = newId()
    // the fork hint lets append() number the header from the fork point
    const s = new Session(this, sid, path.join(this.dir, sid + '.jsonl'), {
      parent: id,
      at: newSeq,
    })
    this.sessions.set(s.id, s)
    s.append(
      'session',
      { title: title || `${parent.title} (fork)`, fork: { parent: id, at: newSeq } },
      { actor },
    )
    return s
  }
  /**
   * Summaries of all sessions, newest activity first.
   */
  list(): Array<SessionSummary & { feed: boolean }> {
    return [...this.sessions.values()]
      .map((s) => ({
        id: s.id,
        title: s.title,
        created: s.header?.ts ?? 0,
        updated: s.events.at(-1)?.ts ?? 0,
        lastSeq: s.lastSeq,
        fork: s.fork,
        feed: s.feed,
      }))
      .sort((a, b) => b.updated - a.updated)
  }
  /**
   * Delete a session and its file.
   */
  delete(id: string): boolean {
    const s = this.open(id)
    if (!s) {
      return false
    }
    s.close()
    fs.rmSync(s.file, { force: true })
    this.sessions.delete(id)
    return true
  }

  /** Folder of archived session logs (`<dir>/archive`; not loaded, not listed). */
  get archiveDir(): string {
    return path.join(this.dir, 'archive')
  }

  /**
   * Archive a session: move its log to `archive/` and drop it from the live sessions.
   */
  archive(id: string): boolean {
    const s = this.open(id)
    if (!s) {
      return false
    }
    s.close()
    fs.mkdirSync(this.archiveDir, { recursive: true, mode: 0o700 })
    fs.renameSync(s.file, path.join(this.archiveDir, `${id}.jsonl`))
    this.sessions.delete(id)
    return true
  }

  /**
   * Archived sessions, newest activity first (read from disk on each call).
   */
  listArchived(): SessionSummary[] {
    let files: string[] = []
    try {
      files = fs.readdirSync(this.archiveDir)
    } catch {
      // ignore: no archive folder yet (or unreadable): nothing archived to list
      return []
    }
    const out: SessionSummary[] = []
    for (const f of files) {
      const id = f.replace(/\.jsonl$/, '')
      if (!f.endsWith('.jsonl') || !ID_RE.test(id)) {
        continue
      }
      try {
        const s = new Session(this, id, path.join(this.archiveDir, f))._load()
        out.push({
          id,
          title: s.title,
          created: s.header?.ts ?? 0,
          updated: s.events.at(-1)?.ts ?? 0,
          lastSeq: s.lastSeq,
          fork: s.fork,
        })
      } catch {
        // unreadable file: skip it
      }
    }
    return out.sort((a, b) => b.updated - a.updated)
  }

  /**
   * Move an archived session back to the live sessions.
   *
   * @throws {Error} unknown id, or a live session with that id exists
   */
  unarchive(id: string): Session {
    if (!ID_RE.test(id)) {
      throw new Error('invalid session id')
    }
    const from = path.join(this.archiveDir, `${id}.jsonl`)
    const to = path.join(this.dir, `${id}.jsonl`)
    if (!fs.existsSync(from)) {
      throw new Error(`no archived session ${id}`)
    }
    if (this.sessions.has(id) || fs.existsSync(to)) {
      throw new Error(`session ${id} already exists`)
    }
    fs.renameSync(from, to)
    const s = new Session(this, id, to)._load()
    this.sessions.set(id, s)
    return s
  }

  /**
   * The fork header of an archived session (null when not a fork), without loading it.
   */
  archivedFork(id: string): ForkPoint | null {
    if (!ID_RE.test(id)) {
      throw new Error('invalid session id')
    }
    const s = new Session(this, id, path.join(this.archiveDir, `${id}.jsonl`))._load()
    return s.fork
  }

  /**
   * Delete an archived session's log.
   */
  deleteArchived(id: string): boolean {
    if (!ID_RE.test(id)) {
      return false
    }
    const f = path.join(this.archiveDir, `${id}.jsonl`)
    if (!fs.existsSync(f)) {
      return false
    }
    fs.rmSync(f, { force: true })
    return true
  }
}
