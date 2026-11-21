/**
 * Out-of-process plugins: any language, JSON-lines over stdio (JSON-RPC 2.0 flavoured).
 * Full spec: docs/PLUGIN_PROTOCOL.md
 *
 * Example (what a plugin process sees on stdin, one JSON object per line):
 *   {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocol":1,"id":"echo-py","config":{}}}
 * and answers on stdout:
 *   {"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"echo","description":"Echo text"}]}}
 */
import { spawn } from 'node:child_process'
import readline from 'node:readline'

/** Version of the stdio protocol, sent to plugins in `initialize`. */
export const PROTOCOL = 1

/**
 * Spawn a process plugin, run the `initialize` handshake and register what it declares
 * (tools, event subscriptions, context blocks) on the kernel API object `k`.
 *
 * @param {{kernel: object, manifest: object, k: object, config: object}} options
 * @returns {Promise<void>} resolves when the plugin answered `initialize`
 * @throws {Error} when the process cannot start or does not answer within 10 s
 */
export async function startProcessPlugin({ kernel, manifest, k, config }) {
  const [cmd, ...args] = manifest.command
  const child = spawn(cmd, args, {
    cwd: manifest.dir,
    stdio: ['pipe', 'pipe', 'pipe'],
    // minimal environment: plugins do not inherit API keys or other secrets
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      LANG: process.env.LANG || 'C.UTF-8',
      PYTHONUNBUFFERED: '1',
      HARNESS_PLUGIN_ID: manifest.id,
    },
  })
  let nextId = 1
  const waiting = new Map()
  let dead = null
  /** Send one JSON-lines message to the plugin (ignored once it is dead). */
  const write = (o) => {
    if (!dead && child.stdin.writable) {
      child.stdin.write(JSON.stringify(o) + '\n')
    }
  }
  /** Send a request to the plugin and wait for its response. */
  const call = (method, params) =>
    new Promise((resolve, reject) => {
      if (dead) {
        return reject(new Error(dead))
      }
      const id = nextId++
      waiting.set(id, { resolve, reject })
      write({ jsonrpc: '2.0', id, method, params })
    })
  /** Send a notification (no response expected). */
  const notify = (method, params) => write({ jsonrpc: '2.0', method, params })

  /** Mark the plugin dead and reject every request still waiting for an answer. */
  const fail = (why) => {
    dead = dead || why
    for (const w of waiting.values()) {
      w.reject(new Error(why))
    }
    waiting.clear()
  }
  child.on('error', (e) => fail(`could not start "${cmd}": ${e.message}`))
  child.on('exit', (code, sig) => fail(`plugin process exited (${sig || code})`))
  child.stderr.on('data', (d) => process.stderr.write(`[${manifest.id}] ${d}`))

  // ---- plugin -> kernel requests
  /** Throw when a request parameter is missing. */
  const need = (p, k2) => {
    if (p?.[k2] === undefined) {
      throw new Error(`missing "${k2}"`)
    }
  }
  /** Requests a plugin process may send to the kernel (method name -> handler). */
  const methods = {
    /** Append an event to a session. Params: {session, kind, payload?, actor?}. */
    'log.append': (p) => {
      need(p, 'session')
      need(p, 'kind')
      return k.log.append(p.session, p.kind, p.payload || {}, { actor: p.actor })
    },
    'log.read': (p) => k.log.read(p.session, { since: p.since, kinds: p.kinds }),
    'log.readAll': (p) => k.log.readAll(p.session),
    'log.latest': (p) => k.log.latest(p.session, p.kind),
    'session.list': () => k.log.list(),
    'session.create': (p) => ({ id: k.log.create({ title: p?.title }).id }),
    'events.emit': (p) => k.events.emit(p.session, p.type, p.data),
    'tools.list': () => k.tools.list(),
    'tools.dispatch': (p) => k.tools.dispatch(p.session, p.call, { signal: undefined }),
    /** One model call through the "llm" service, logged as an `llm_call` event. Needs permission "llm". */
    'llm.complete': (p) => llmComplete(k, manifest, config, p),
  }
  const rl = readline.createInterface({ input: child.stdout })
  /** Handle one line from the plugin: a request for the kernel, a notification, or a response. */
  rl.on('line', async (line) => {
    if (!line.trim()) {
      return
    }
    let m
    try {
      m = JSON.parse(line)
    } catch {
      return k.logger('non-JSON line on stdout (ignored):', line.slice(0, 200))
    }
    if (m.method) {
      if (m.method === 'tool.progress') {
        return k.events.emit(m.params.session, 'progress', {
          call_id: m.params.call_id,
          stream: m.params.stream || 'stdout',
          text: String(m.params.text ?? ''),
        })
      }
      if (m.method === 'log') {
        return k.logger(String(m.params?.message ?? ''))
      }
      const fn = methods[m.method]
      if (m.id === undefined) {
        return
      } // unknown notification
      try {
        if (!fn) {
          throw new Error(`unknown method "${m.method}"`)
        }
        write({ jsonrpc: '2.0', id: m.id, result: (await fn(m.params || {})) ?? null })
      } catch (e) {
        write({ jsonrpc: '2.0', id: m.id, error: { message: e.message } })
      }
    } else if (m.id !== undefined && waiting.has(m.id)) {
      const w = waiting.get(m.id)
      waiting.delete(m.id)
      m.error ? w.reject(new Error(m.error.message || 'plugin error')) : w.resolve(m.result)
    }
  })

  const init = await Promise.race([
    call('initialize', {
      protocol: PROTOCOL,
      id: manifest.id,
      config,
      dataDir: k.dataDir,
      home: kernel.home,
    }),
    new Promise((_, rej) =>
      setTimeout(() => rej(new Error('initialize timed out after 10s')), 10_000),
    ),
  ])
  k.onStop(async () => {
    notify('shutdown', {})
    setTimeout(() => child.kill('SIGKILL'), 2000).unref()
  })

  for (const t of init?.tools || []) {
    k.tools.register({
      name: t.name,
      description: t.description || '',
      parameters: t.parameters || { type: 'object', properties: {} },
      tier: t.tier || 'READ',
      timeoutMs: t.timeoutMs || 0,
      /** Forward the tool call to the plugin process. */
      run: async (a, ctx) => {
        /** Tell the plugin process that the user cancelled this call. */
        const onAbort = () => notify('tool.cancel', { call_id: ctx.callId, session: ctx.session })
        ctx.signal.addEventListener('abort', onAbort, { once: true })
        try {
          return await call('tool.call', {
            tool: t.name,
            args: a,
            session: ctx.session,
            call_id: ctx.callId,
          })
        } finally {
          ctx.signal.removeEventListener('abort', onAbort)
        }
      },
    })
  }
  if (init?.effectiveConfig && typeof init.effectiveConfig === 'object') {
    k.settings.effective(() => init.effectiveConfig)
  }
  for (const kind of init?.userEvents || []) {
    k.events.acceptUser(kind)
  }
  for (const kind of init?.subscribe || []) {
    k.events.on(kind, (event) => notify('event', { event }))
  }
  for (const c of init?.context || []) {
    k.context.add({
      id: c.id,
      requiresTools: !!c.requiresTools,
      order: c.order,
      /** Context text is fixed by the plugin at initialize time. */
      system: () => c.text,
    })
  }
}

/** Default timeout of one plugin model call. */
const LLM_TIMEOUT_MS = 300_000

/**
 * Run one non-streaming completion for a process plugin and log it. The plugin never sees API keys;
 * the kernel calls the "llm" service and appends one `llm_call` event (request and response, or the
 * error) to the session, so every model judgment a plugin makes can be rebuilt from the log.
 *
 * Example params: {session, messages:[{role:'user', content:'…'}], purpose:'judge', model?, provider?}
 * Defaults for provider/model/temperature/effort come from the plugin config key `llm`.
 *
 * @param {object} k  the plugin's kernel API
 * @param {object} manifest
 * @param {object} config  the plugin config
 * @param {object} p  request params
 * @returns {Promise<{content: string, usage: object, seq: number}>}
 * @throws {Error} without permission "llm", without an "llm" service, or on an upstream error
 */
async function llmComplete(k, manifest, config, p) {
  if (!(manifest.permissions || []).includes('llm')) {
    throw new Error('permission "llm" is not granted in plugin.json')
  }
  if (!p?.session || !Array.isArray(p.messages) || !p.messages.length) {
    throw new Error('llm.complete needs {session, messages:[...]}')
  }
  const llm = k.services.optional('llm')
  if (!llm) {
    throw new Error('no plugin provides the "llm" service')
  }
  const d = config?.llm || {}
  const request = {
    provider: p.provider || d.provider || 'azure',
    model: p.model || d.model || '',
    effort: p.effort ?? d.effort ?? '',
    temperature: p.temperature ?? d.temperature ?? '',
    messages: p.messages,
  }
  const purpose = String(p.purpose || '').slice(0, 80)
  const signal = AbortSignal.timeout(Number(d.timeoutMs) || LLM_TIMEOUT_MS)
  let content = ''
  let usage = null
  try {
    for await (const delta of llm.stream({ ...request, signal })) {
      if (delta.toolCalls) {
        usage = delta.usage || null
        break
      }
      content += delta.content || ''
    }
  } catch (e) {
    k.log.append(p.session, 'llm_call', { purpose, request, error: e.message })
    throw e
  }
  const ev = k.log.append(p.session, 'llm_call', { purpose, request, response: { content, usage } })
  return { content, usage, seq: ev.seq }
}
