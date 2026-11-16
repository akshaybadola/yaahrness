// Out-of-process plugins: any language, JSON-lines over stdio (JSON-RPC 2.0 flavoured).
// Full spec: docs/PLUGIN_PROTOCOL.md
import { spawn } from 'node:child_process'
import readline from 'node:readline'

export const PROTOCOL = 1

export async function startProcessPlugin({ kernel, manifest, k, config }) {
  const [cmd, ...args] = manifest.command
  const child = spawn(cmd, args, {
    cwd: manifest.dir,
    stdio: ['pipe', 'pipe', 'pipe'],
    // minimal environment: plugins do not inherit API keys or other secrets
    env: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: process.env.LANG || 'C.UTF-8', PYTHONUNBUFFERED: '1', HARNESS_PLUGIN_ID: manifest.id },
  })
  let nextId = 1
  const waiting = new Map()
  let dead = null
  const write = (o) => { if (!dead && child.stdin.writable) child.stdin.write(JSON.stringify(o) + '\n') }
  const call = (method, params) => new Promise((resolve, reject) => {
    if (dead) return reject(new Error(dead))
    const id = nextId++
    waiting.set(id, { resolve, reject })
    write({ jsonrpc: '2.0', id, method, params })
  })
  const notify = (method, params) => write({ jsonrpc: '2.0', method, params })

  const fail = (why) => { dead = dead || why; for (const w of waiting.values()) w.reject(new Error(why)); waiting.clear() }
  child.on('error', (e) => fail(`could not start "${cmd}": ${e.message}`))
  child.on('exit', (code, sig) => fail(`plugin process exited (${sig || code})`))
  child.stderr.on('data', (d) => process.stderr.write(`[${manifest.id}] ${d}`))

  // ---- plugin -> kernel requests
  const need = (p, k2) => { if (p?.[k2] === undefined) throw new Error(`missing "${k2}"`) }
  const methods = {
    'log.append': (p) => { need(p, 'session'); need(p, 'kind'); return k.log.append(p.session, p.kind, p.payload || {}, { actor: p.actor }) },
    'log.read': (p) => k.log.read(p.session, { since: p.since, kinds: p.kinds }),
    'log.readAll': (p) => k.log.readAll(p.session),
    'log.latest': (p) => k.log.latest(p.session, p.kind),
    'session.list': () => k.log.list(),
    'session.create': (p) => ({ id: k.log.create({ title: p?.title }).id }),
    'events.emit': (p) => k.events.emit(p.session, p.type, p.data),
    'tools.list': () => k.tools.list(),
    'tools.dispatch': (p) => k.tools.dispatch(p.session, p.call, { signal: undefined }),
  }
  const rl = readline.createInterface({ input: child.stdout })
  rl.on('line', async (line) => {
    if (!line.trim()) return
    let m
    try { m = JSON.parse(line) } catch { return k.logger('non-JSON line on stdout (ignored):', line.slice(0, 200)) }
    if (m.method) {
      if (m.method === 'tool.progress') return k.events.emit(m.params.session, 'progress', { call_id: m.params.call_id, stream: m.params.stream || 'stdout', text: String(m.params.text ?? '') })
      if (m.method === 'log') return k.logger(String(m.params?.message ?? ''))
      const fn = methods[m.method]
      if (m.id === undefined) return // unknown notification
      try {
        if (!fn) throw new Error(`unknown method "${m.method}"`)
        write({ jsonrpc: '2.0', id: m.id, result: (await fn(m.params || {})) ?? null })
      } catch (e) { write({ jsonrpc: '2.0', id: m.id, error: { message: e.message } }) }
    } else if (m.id !== undefined && waiting.has(m.id)) {
      const w = waiting.get(m.id); waiting.delete(m.id)
      m.error ? w.reject(new Error(m.error.message || 'plugin error')) : w.resolve(m.result)
    }
  })

  const init = await Promise.race([
    call('initialize', { protocol: PROTOCOL, id: manifest.id, config, dataDir: k.dataDir, home: kernel.home }),
    new Promise((_, rej) => setTimeout(() => rej(new Error('initialize timed out after 10s')), 10_000)),
  ])
  k.onStop(async () => { notify('shutdown', {}); setTimeout(() => child.kill('SIGKILL'), 2000).unref(); })

  for (const t of init?.tools || []) {
    k.tools.register({
      name: t.name, description: t.description || '', parameters: t.parameters || { type: 'object', properties: {} }, tier: t.tier || 'READ', timeoutMs: t.timeoutMs || 0,
      run: async (a, ctx) => {
        const onAbort = () => notify('tool.cancel', { call_id: ctx.callId, session: ctx.session })
        ctx.signal.addEventListener('abort', onAbort, { once: true })
        try { return await call('tool.call', { tool: t.name, args: a, session: ctx.session, call_id: ctx.callId }) }
        finally { ctx.signal.removeEventListener('abort', onAbort) }
      },
    })
  }
  for (const kind of init?.subscribe || []) k.events.on(kind, (event) => notify('event', { event }))
  for (const c of init?.context || []) k.context.add({ id: c.id, requiresTools: !!c.requiresTools, order: c.order, system: () => c.text })
}
