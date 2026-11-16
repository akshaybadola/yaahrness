// Append-only JSONL session log + content-addressed blob store. This is the ONLY durable state
// of the kernel: context, replay, forking, audit and the UI are all reads of these files.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'

export const ID_RE = /^[A-Za-z0-9_-]{1,64}$/
export const SHA_RE = /^[a-f0-9]{64}$/
export const LOG_VERSION = 1
export const newId = () => Date.now().toString(36) + crypto.randomBytes(5).toString('hex')

export class Blobs {
  constructor(dir) {
    this.dir = dir
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  }
  path(sha) {
    if (!SHA_RE.test(sha)) throw new Error('invalid blob id')
    return path.join(this.dir, sha)
  }
  put(data) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8')
    const sha = crypto.createHash('sha256').update(buf).digest('hex')
    const p = this.path(sha)
    if (!fs.existsSync(p)) {
      fs.writeFileSync(p + '.tmp', buf)
      fs.renameSync(p + '.tmp', p)
    }
    return sha
  }
  has(sha) { return SHA_RE.test(sha) && fs.existsSync(this.path(sha)) }
  get(sha) { return fs.readFileSync(this.path(sha)) }
  getText(sha) { return this.get(sha).toString('utf8') }
  // data:image/png;base64,... -> {blob, mime}   and back
  putDataUrl(url) {
    const m = /^data:([\w/+.-]+);base64,(.*)$/s.exec(String(url))
    if (!m) throw new Error('not a base64 data URL')
    return { blob: this.put(Buffer.from(m[2], 'base64')), mime: m[1] }
  }
  getDataUrl({ blob, mime }) { return `data:${mime};base64,${this.get(blob).toString('base64')}` }
}

export class Session {
  constructor(store, id, file) {
    this.store = store
    this.id = id
    this.file = file
    this.events = [] // own events only (a fork's inherited prefix is read from the parent)
    this.fd = null
    this.header = null
  }
  _load() {
    const text = fs.existsSync(this.file) ? fs.readFileSync(this.file, 'utf8') : ''
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      try { this.events.push(JSON.parse(line)) } catch { /* torn last line after a crash: ignore */ }
    }
    this.header = this.events[0]?.kind === 'session' ? this.events[0] : null
    return this
  }
  get lastSeq() { return this.events.at(-1)?.seq ?? 0 }
  get fork() { return this.header?.payload?.fork || null }
  get title() {
    for (let i = this.events.length - 1; i >= 0; i--) {
      const e = this.events[i]
      if (e.kind === 'meta' && e.payload?.title) return e.payload.title
    }
    return this.header?.payload?.title || 'New chat'
  }

  // One line, flush + fsync, never rewritten. Returns the stored event.
  append(kind, payload = {}, { actor = 'system' } = {}) {
    if (typeof kind !== 'string' || !/^[a-z][\w.:-]{0,47}$/i.test(kind)) throw new Error(`invalid event kind "${kind}"`)
    const prev = this.events.at(-1)
    const ev = {
      seq: (prev?.seq ?? (this.fork ? this.fork.at : 0)) + 1,
      ts: Date.now() / 1000,
      session: this.id,
      kind,
      payload,
      parent: prev?.seq ?? (this.fork ? this.fork.at : null),
      actor,
      v: LOG_VERSION,
    }
    if (this.fd === null) {
      this.fd = fs.openSync(this.file, 'a', 0o600)
      // a crash can leave a torn last line without "\n": terminate it so our line starts fresh
      const size = fs.fstatSync(this.fd).size
      if (size > 0) { const b = Buffer.alloc(1); fs.readSync(fs.openSync(this.file, 'r'), b, 0, 1, size - 1); if (b[0] !== 10) fs.writeSync(this.fd, '\n') }
    }
    fs.writeSync(this.fd, JSON.stringify(ev) + '\n')
    fs.fsyncSync(this.fd)
    this.events.push(ev)
    if (kind === 'session' && !this.header) this.header = ev
    this.store.emit('event', ev)
    return ev
  }
  read({ since = 0, kinds } = {}) {
    return this.events.filter((e) => e.seq > since && (!kinds || kinds.includes(e.kind)))
  }
  // Events as seen along this branch: the parent's events up to the fork point, then our own.
  readAll(until = Infinity) {
    const own = this.events.filter((e) => e.seq <= until)
    if (!this.fork) return own
    const parent = this.store.open(this.fork.parent)
    const prefix = parent ? parent.readAll(Math.min(this.fork.at, until)) : []
    return [...prefix, ...own.filter((e) => e.kind !== 'session' || !prefix.length)]
  }
  latest(kind) {
    for (let i = this.events.length - 1; i >= 0; i--) if (this.events[i].kind === kind) return this.events[i]
    return this.fork ? this.readAll().reverse().find((e) => e.kind === kind) || null : null
  }
  close() { if (this.fd !== null) { fs.closeSync(this.fd); this.fd = null } }
}

export class SessionStore extends EventEmitter {
  constructor({ dir }) {
    super()
    this.setMaxListeners(0)
    this.dir = dir
    this.sessions = new Map()
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    for (const f of fs.readdirSync(dir)) {
      const id = f.replace(/\.jsonl$/, '')
      if (f.endsWith('.jsonl') && ID_RE.test(id)) this.sessions.set(id, new Session(this, id, path.join(dir, f))._load())
    }
  }
  create({ id = newId(), title = 'New chat', meta = {}, actor = 'system' } = {}) {
    if (!ID_RE.test(id)) throw new Error('invalid session id')
    if (this.sessions.has(id)) throw new Error(`session "${id}" exists`)
    const s = new Session(this, id, path.join(this.dir, id + '.jsonl'))
    this.sessions.set(id, s)
    s.append('session', { title, ...meta }, { actor })
    return s
  }
  open(id) { return this.sessions.get(String(id)) || null }
  // Fork = a new file whose header points at (parent, seq). Nothing is copied.
  fork(id, at, { title, actor = 'user' } = {}) {
    const parent = this.open(id)
    if (!parent) throw new Error('no such session')
    const upto = parent.readAll().filter((e) => e.seq <= at)
    if (!upto.length) throw new Error('fork point is before the first event')
    const newSeq = upto.at(-1).seq
    const s = new Session(this, newId(), null)
    s.file = path.join(this.dir, s.id + '.jsonl')
    s.header = { payload: { fork: { parent: id, at: newSeq } } } // lets append() number from the fork point
    this.sessions.set(s.id, s)
    s.append('session', { title: title || `${parent.title} (fork)`, fork: { parent: id, at: newSeq } }, { actor })
    return s
  }
  list() {
    return [...this.sessions.values()]
      .map((s) => ({
        id: s.id, title: s.title, created: s.header?.ts ?? 0, updated: s.events.at(-1)?.ts ?? 0,
        lastSeq: s.lastSeq, fork: s.fork,
      }))
      .sort((a, b) => b.updated - a.updated)
  }
  delete(id) {
    const s = this.open(id)
    if (!s) return false
    s.close()
    fs.rmSync(s.file, { force: true })
    this.sessions.delete(id)
    return true
  }
}
