/**
 * sandbox-console plugin: interactive consoles for the user over a sandbox. A page at
 * `/api/sandbox-console/` opens a terminal (xterm.js) in a chat's sandbox when the backend offers
 * `pty`, or a command box when it offers only `exec` (service-backed with a cwd/env wrapper, or
 * tool-backed over configured tools such as the trainer's `trainer_sandbox_*`).
 *
 * Consoles are for the user only. The agent's code runs through `sandbox_exec` / `bash`; the
 * console's tools are `private` (in no agent tool list, dispatchable only by this plugin) and its
 * policy allows them only in its own session. Everything is audited in that session: opening is
 * one dispatched call, each exec command is one tool call, a terminal logs `console_input`
 * (batched) and `console_output` (escape codes stripped, capped, alternate screen marked).
 * Terminal output travels as ephemeral `sandbox-console.data` events on the console session's
 * SSE stream; input and resize are POST routes.
 *
 * Example (harness.config.yaml, as JSON):
 *   { "plugins": { "enabled": ["sandbox-podman", "code-exec", "sandbox-console", "ui-web"],
 *     "runtime": { "sandbox-console": "host:console" } } }
 *   then open http://127.0.0.1:<port>/api/sandbox-console/  (or /console in a chat)
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createRequire, stripTypeScriptTypes } from 'node:module'
import { fileURLToPath } from 'node:url'
import type { ExecResult, SandboxService } from '../../sdk/services.ts'
import type { Decision, PluginApi, PluginEvent, ToolResult } from '../../sdk/types.ts'
import { buildScript, parseResult } from './wrapper.ts'
import type { ShellState } from './wrapper.ts'
import { Term, TERM_DEFAULTS } from './term.ts'
import { chooseMethod, toolCall, toolNames, toolsConfig, TARGET_RE } from './providers.ts'
import type { Method, ToolAction, ToolsConfig } from './providers.ts'

/** The checked config (checkConfig). */
export interface ConsoleConfig {
  sessionTitle: string
  provider: 'auto' | 'pty' | 'exec' | 'tools'
  shell: string[]
  autoAllow: boolean
  historyLimit: number
  commandTimeoutS: number
  maxTerms: number
  outputRate: number
  logOutputMax: number
  tools: ToolsConfig | null
  openIn: 'newtab' | 'inline'
  ephemeralIdleS: number
}

/** An exec console: its target chat, the baseline environment and the replayed shell state. */
interface ExecTerm {
  target: string
  baseline: Record<string, string>
  state: ShellState
}

/** Persisted state (state.json). */
interface State {
  session?: string
  execTerms: Record<string, ExecTerm>
}

/** Defaults; config is merged over them. */
export const DEFAULTS: ConsoleConfig = {
  sessionTitle: 'Sandbox console',
  provider: 'auto', // auto | pty | exec | tools
  shell: ['bash', '-l'], // argv of a new terminal
  autoAllow: true,
  historyLimit: 200,
  commandTimeoutS: 600, // exec consoles (service-backed)
  maxTerms: 8,
  outputRate: TERM_DEFAULTS.outputRate,
  logOutputMax: TERM_DEFAULTS.logOutputMax,
  tools: null, // provider "tools": see providers.js
  openIn: 'newtab', // what a bare /console does: newtab | inline (a drawer below the chat)
  ephemeralIdleS: 90, // an inline terminal whose page stopped sending heartbeats is killed
}

/** Private tools this plugin registers (never in an agent's tool list). */
export const OPEN_TOOL = 'sandbox_console_open'
export const EXEC_TOOL = 'sandbox_console_exec'
export const PRIVATE_TOOLS = new Set([OPEN_TOOL, EXEC_TOOL])

/** Keys of the trainer's console (renamed trainer-console): refused here with a pointer. */
export const TRAINER_KEYS = ['vm', 'timeoutS']

/** Largest input batch (characters); the page splits pastes into 64 KB chunks. */
const MAX_INPUT = 256 * 1024
/** Largest exec command. */
const MAX_CMD = 64 * 1024

/**
 * Refuse configs written for the trainer's console and complete the rest.
 */
export function checkConfig(config: Record<string, unknown> = {}): ConsoleConfig {
  const old = TRAINER_KEYS.filter((key) => key in (config || {}))
  if (old.length) {
    throw new Error(
      `sandbox-console: ${old.join(', ')} ${old.length > 1 ? 'are' : 'is'} a trainer console setting. ` +
        'The trainer\'s console was renamed trainer-console: move this config to plugins.config["trainer-console"] ' +
        '(and rename it in plugins.enabled / plugins.runtime). For trainer workspaces in this console use ' +
        'provider "tools" (see plugins/sandbox-console/README.md).',
    )
  }
  const cfg = { ...DEFAULTS, ...config } as ConsoleConfig
  if (!['newtab', 'inline'].includes(cfg.openIn)) {
    throw new Error(`sandbox-console: openIn must be "newtab" or "inline", not "${cfg.openIn}"`)
  }
  if (!(Number(cfg.ephemeralIdleS) > 0)) {
    throw new Error('sandbox-console: ephemeralIdleS must be a positive number of seconds')
  }
  if (!['auto', 'pty', 'exec', 'tools'].includes(cfg.provider)) {
    throw new Error(`sandbox-console: unknown provider "${cfg.provider}"`)
  }
  if (
    !Array.isArray(cfg.shell) ||
    !cfg.shell.length ||
    !cfg.shell.every((a) => typeof a === 'string')
  ) {
    throw new Error('sandbox-console: shell must be a non-empty argv list')
  }
  if (cfg.provider === 'tools') {
    cfg.tools = toolsConfig((cfg.tools || {}) as Partial<ToolsConfig>)
  }
  return cfg
}

/**
 * Policy decision for one call.
 */
export function consoleDecision(
  a: { session: string; call: { id: string; name: string } },
  {
    consoleSession,
    cfg,
    consoleTools,
    shCalls,
  }: {
    consoleSession?: string | undefined
    cfg: Pick<ConsoleConfig, 'autoAllow'>
    consoleTools: Set<string>
    shCalls: Map<string, string>
  },
): Decision {
  const name = a?.call?.name
  if (name !== undefined && PRIVATE_TOOLS.has(name) && a.session !== consoleSession) {
    return { deny: 'sandbox console tools run only in the sandbox console session' }
  }
  if (name === 'bash' && shCalls.get(a.call.id) === a.session) {
    return { allow: 'typed by the user with /sh' }
  }
  if (cfg.autoAllow !== false && consoleSession && a.session === consoleSession) {
    return name !== undefined && consoleTools.has(name)
      ? { allow: 'typed in the sandbox console' }
      : undefined
  }
  return undefined
}

/**
 * A dispatcher result as the page gets it: the tool's JSON content parsed when possible.
 */
export function toReply(r: ToolResult & { ok?: boolean }): {
  ok: boolean
  denied: boolean
  result: unknown
  error: string | null
} {
  let result: unknown = r.content
  try {
    result = JSON.parse(r.content ?? '')
  } catch {
    // plain text
  }
  return {
    ok: !!r.ok,
    denied: !!r.denied,
    result: r.ok ? result : null,
    error: r.ok ? null : String(r.content || 'failed'),
  }
}

/**
 * Past exec commands of the console session, oldest first.
 */
export function historyFrom(
  events: readonly PluginEvent[],
  execTools: Set<string>,
  limit = 200,
): Array<Record<string, unknown>> {
  const results = new Map<unknown, ToolResult & { ok?: boolean }>()
  for (const e of events) {
    if (e.kind === 'tool_result') {
      results.set(e.payload?.call_id, e.payload)
    }
  }
  const out: Array<Record<string, unknown>> = []
  for (const e of events) {
    if (e.kind !== 'tool_call' || !execTools.has(e.payload?.name)) {
      continue
    }
    const p = e.payload
    const r = results.get(p.call_id)
    out.push({
      call_id: p.call_id,
      ts: e.ts,
      term: p.args?.term,
      target: p.args?.target ?? p.args?.workspace,
      cmd: p.args?.cmd,
      pending: !r,
      ...(r ? toReply(r) : { ok: null }),
    })
  }
  return out.slice(-limit)
}

/**
 * Query parameters as a plain object (URLSearchParams in a plugin host, either form in-process).
 */
export const queryOf = (ctx: { query?: unknown } | undefined): Record<string, string> => {
  const q = ctx?.query
  if (!q) {
    return {}
  }
  return q instanceof URLSearchParams
    ? Object.fromEntries(q.entries())
    : { ...(q as Record<string, string>) }
}

/** Random letters/digits (wrapper nonces, ids). */
const rand = (n = 12) => crypto.randomBytes(n).toString('hex')

/** Test hook: internals of the most recently set-up instance. */
export const _test: { current: Record<string, unknown> | null } = { current: null }

/**
 * Where the xterm.js files are, if the npm dependency is installed.
 */
function xtermFiles(): { js: string; css: string; fit: string } | null {
  try {
    const req = createRequire(import.meta.url)
    const dir = path.dirname(req.resolve('@xterm/xterm/package.json'))
    const fitDir = path.dirname(req.resolve('@xterm/addon-fit/package.json'))
    const files = {
      js: path.join(dir, 'lib', 'xterm.js'),
      css: path.join(dir, 'css', 'xterm.css'),
      fit: path.join(fitDir, 'lib', 'addon-fit.js'),
    }
    return Object.values(files).every((f) => fs.existsSync(f)) ? files : null
  } catch {
    return null
  }
}

export default {
  /**
   * Plugin entry point.
   */
  async setup(k: PluginApi<Record<string, unknown>>) {
    const cfg = checkConfig(k.config)
    k.settings.effective(() => cfg)
    const here = path.dirname(fileURLToPath(import.meta.url))
    const page = fs.readFileSync(path.join(here, 'ui', 'console.html'), 'utf8')
    // a browser module served by a route of its own (also to the console page): type-stripped
    const termClient = stripTypeScriptTypes(
      fs.readFileSync(path.join(here, 'ui', 'term-client.ts'), 'utf8'),
    )
    const xterm = xtermFiles()
    const sandbox: SandboxService | null =
      cfg.provider === 'tools' ? null : await k.services.optional('sandbox')
    const method: Method = await chooseMethod(cfg, sandbox)
    /** The sandbox service (pty and exec consoles only; the tools provider has none). */
    const sb = (): SandboxService => {
      if (!sandbox) {
        throw new Error('this console has no sandbox service (provider "tools")')
      }
      return sandbox
    }
    /** The tools block (provider "tools" only). */
    const tc = (): ToolsConfig => {
      if (!cfg.tools) {
        throw new Error('this console has no tools block (provider is not "tools")')
      }
      return cfg.tools
    }
    const stateFile = path.join(k.dataDir, 'state.json')
    let state: State = { execTerms: {} }
    try {
      state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    } catch {
      state = { execTerms: {} } // ignore: no state yet (first start) or a damaged file
    }
    state.execTerms ||= {} // exec consoles: {id: {target, baseline, state}}
    const save = () => fs.writeFileSync(stateFile, JSON.stringify(state))
    const terms = new Map<string, Term>() // pty terminals (in memory; they die with the plugin)
    const busy = new Set<string>() // exec terms with a command running
    const shCalls = new Map<string, string>() // /sh call id -> chat session
    let counter = 0
    const consoleTools = new Set([...PRIVATE_TOOLS, ...(method === 'tools' ? toolNames(tc()) : [])])
    const execTools = new Set([EXEC_TOOL, ...(method === 'tools' ? [tc().exec] : [])])

    await k.policy.add({
      id: 'sandbox-console',
      /** Console tools only in the console session; /sh calls by id (see consoleDecision). */
      check: (a) =>
        consoleDecision(a, { consoleSession: state.session, cfg, consoleTools, shCalls }),
    })

    /**
     * The console session (created on first use, reused while it exists).
     */
    async function session(): Promise<string> {
      const ids = new Set((await k.log.list()).map((x) => x.id))
      if (!state.session || !ids.has(state.session) || !(await ownSession(state.session))) {
        state.session = (await k.log.create({ title: cfg.sessionTitle })).id
        state.execTerms = {}
        save()
      }
      await ensureGrants(state.session)
      return state.session
    }

    /**
     * Was `id` created by this plugin? Only such a session is reused as the console session:
     * the policy auto-allows console tools there, so a stale or edited state.json naming a chat
     * must not turn that chat into the console (the trainer console had the same check added).
     */
    async function ownSession(id: string): Promise<boolean> {
      try {
        return (await k.log.latest(id, 'session'))?.actor === k.id
      } catch {
        return false // ignore: not reachable, so certainly not ours
      }
    }

    const granted = new Set<string>()
    /**
     * "Always allow" for the console's tools in the console session: the kernel records the grant
     * (k.approvals.grant; only in a session this plugin created) and the approvals and guard
     * plugins honour it (their "approve" outranks this plugin's "allow"). Only with `autoAllow`;
     * the agent's sessions are unaffected.
     */
    async function ensureGrants(s: string) {
      if (cfg.autoAllow === false || granted.has(s)) {
        return
      }
      try {
        for (const tool of consoleTools) {
          await k.approvals.grant(s, {
            tool,
            reason: "commands typed in the sandbox console are the user's approval (autoAllow)",
          })
        }
      } catch (e) {
        // e.g. running as a plugin host without the operator's grant: commands then ask for approval
        k.logger?.warn?.(`autoAllow is off: ${(e as Error).message}`)
      }
      granted.add(s)
    }

    /**
     * Dispatch one tool call in the console session.
     */
    async function dispatch(
      tool: string,
      args: Record<string, unknown>,
    ): Promise<ReturnType<typeof toReply> & { session: string }> {
      const s = await session()
      counter += 1
      const r = await k.tools.dispatch(s, {
        id: `console-${Date.now().toString(36)}-${counter}`,
        name: tool,
        args,
      })
      return { ...toReply(r), session: s }
    }

    /** Chat sessions a console may open into (not feeds, not the console session). */
    async function chatSessions() {
      return (await k.log.list())
        .filter((x) => !x.feed && !x.archived && x.id !== state.session)
        .map((x) => ({ id: x.id, title: x.title || x.id }))
    }

    /** Throw unless `target` is a chat session. */
    async function needChat(target: unknown): Promise<string> {
      if (typeof target !== 'string' || !TARGET_RE.test(target)) {
        throw new Error('target session required')
      }
      if (!(await chatSessions()).some((x) => x.id === target)) {
        throw new Error(`no chat session ${target}`)
      }
      return target
    }

    /**
     * Run the wrapper for one exec console command (or the baseline probe with cmd ':').
     */
    async function wrapped(
      target: string,
      cmd: string,
      st: ShellState,
      baseline: Record<string, string>,
    ): Promise<{ r: ExecResult; p: ReturnType<typeof parseResult> }> {
      const nonce = rand(12)
      const r = await sb().exec({
        session: target,
        argv: ['bash', '-c', buildScript(cmd, st, nonce)],
        timeoutMs: cfg.commandTimeoutS * 1000,
      })
      return { r, p: parseResult(r.stdout || '', nonce, baseline, st) }
    }

    if (method !== 'tools') {
      k.tools.register({
        name: OPEN_TOOL,
        private: true,
        tier: 'ACT',
        description:
          "Open a console in a chat's sandbox (user only: typed in the sandbox console page).",
        parameters: {
          type: 'object',
          properties: {
            target: { type: 'string', description: 'chat session whose sandbox to open' },
            mode: { type: 'string', enum: ['pty', 'exec'] },
            cols: { type: 'integer', minimum: 10, maximum: 500 },
            rows: { type: 'integer', minimum: 4, maximum: 300 },
            ephemeral: {
              type: 'boolean',
              description: 'inline drawer: killed when its page stops sending heartbeats',
            },
          },
          required: ['target'],
        },
        /** Open a terminal (pty) or an exec console (baseline probe through the wrapper). */
        run: async (
          a: { target: string; mode?: string; cols?: number; rows?: number; ephemeral?: boolean },
          ctx,
        ) => {
          const target = await needChat(a.target)
          const mode = a.mode || (method === 'pty' ? 'pty' : 'exec')
          const id = `t${rand(6)}`
          if (mode === 'pty') {
            if (method !== 'pty') {
              throw new Error('this sandbox has no terminals (console: exec)')
            }
            if (terms.size >= cfg.maxTerms) {
              throw new Error(`at most ${cfg.maxTerms} terminals are open; close one first`)
            }
            const s = ctx.session
            const pty = sb().pty
            if (!pty) {
              throw new Error('this sandbox has no terminals')
            }
            const handle = await pty.call(sb(), target, {
              argv: cfg.shell,
              cols: a.cols || 80,
              rows: a.rows || 24,
            })
            const t = new Term({
              id,
              target,
              handle,
              cfg: { outputRate: cfg.outputRate, logOutputMax: cfg.logOutputMax },
              emit: (type: string, data: object) => k.events.emit(s, type, data),
              /** Log a terminal event in the session (a failure is only logged). */
              log: (kind: string, payload: object) => {
                Promise.resolve()
                  .then(() => k.log.append(s, kind, payload))
                  .catch((e: Error) => k.logger?.warn?.(`console log failed: ${e.message}`))
              },
            })
            t.ephemeral = !!a.ephemeral
            t.lastSeen = Date.now()
            terms.set(id, t)
            handle.onExit(() => setTimeout(() => terms.delete(id), 60_000).unref?.())
            return JSON.stringify({ term: id, mode, target })
          }
          const { r, p } = await wrapped(target, ':', {}, {})
          if (p.stateLost) {
            throw new Error(
              `could not read the shell state (exit ${r.exitCode}): ${r.stderr || ''}`,
            )
          }
          state.execTerms[id] = {
            target,
            baseline: p.vars ?? {},
            state: { cwd: p.state.cwd ?? '', env: {}, unset: [] },
          }
          save()
          return JSON.stringify({ term: id, mode, target, cwd: p.state.cwd })
        },
      })

      k.tools.register({
        name: EXEC_TOOL,
        private: true,
        tier: 'ACT',
        description: 'Run one command typed in an exec console (user only).',
        parameters: {
          type: 'object',
          properties: { term: { type: 'string' }, cmd: { type: 'string' } },
          required: ['term', 'cmd'],
        },
        /** One command: the wrapper restores cwd/env, runs it, saves the new state. */
        run: async (a: { term: string; cmd: string }) => {
          const t = state.execTerms[a.term]
          if (!t) {
            throw new Error(`no exec console ${a.term}`)
          }
          if (busy.has(a.term)) {
            throw new Error('a command is already running in this console')
          }
          busy.add(a.term)
          try {
            const { r, p } = await wrapped(t.target, a.cmd, t.state, t.baseline)
            t.state = p.state
            save()
            return JSON.stringify({
              exit_code: r.exitCode,
              stdout: p.stdout,
              stderr: r.stderr || '',
              cwd: p.state.cwd,
              ...(r.timedOut ? { timed_out: true } : {}),
              ...(r.aborted ? { cancelled: true } : {}),
              ...(r.truncated ? { truncated: true } : {}),
              ...(p.stateLost ? { state_lost: true } : {}),
            })
          } finally {
            busy.delete(a.term)
          }
        },
      })
    }

    /** Send a JSON response. */
    function send(res: ServerResponse, code: number, body: unknown) {
      res.statusCode = code
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(body))
    }

    /* eslint-disable @typescript-eslint/no-explicit-any -- request bodies: each route checks the
       fields it reads */
    /** The request body (in a plugin host it comes through ctx.json()). */
    async function body(
      req: IncomingMessage & { body?: unknown },
      ctx: { json?: () => Promise<unknown> } | undefined,
    ): Promise<Record<string, any>> {
      if (ctx?.json) {
        return (await ctx.json()) || {}
      }
      if (req.body !== undefined) {
        return typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {}
      }
      const chunks: Buffer[] = []
      for await (const c of req) {
        chunks.push(c as Buffer)
      }
      const text = Buffer.concat(chunks).toString('utf8')
      return text ? JSON.parse(text) : {}
    }

    type RouteCtx = Parameters<Parameters<typeof k.http.route>[2]>[2]
    /** A route whose handler returns the JSON reply; errors become 400. */
    const route = (
      method_: string,
      p: string,
      fn: (b: Record<string, any>, ctx: RouteCtx, req: IncomingMessage) => Promise<unknown>,
    ) =>
      k.http.route(method_, p, async (req, res, ctx) => {
        try {
          const b = method_ === 'GET' ? {} : await body(req, ctx)
          send(res, 200, await fn(b, ctx, req))
        } catch (e) {
          send(res, 400, { ok: false, error: String((e as Error).message || e) })
        }
      })

    /**
     * The chat a request is about, from the URL's query: the kernel lets the plugin reach a
     * session the user names in the URL (docs/SECURITY.md, session scope), not one in the body.
     * A body value is still accepted when it matches (older clients send only the body).
     *
     * Example: fromUrl(ctx, 'target', b.target)  // POST /open?target=<chat>
     */
    const fromUrl = (ctx: RouteCtx, name: string, fromBody: unknown): unknown => {
      const q = ctx.query?.get?.(name)
      if (q && fromBody !== undefined && fromBody !== q) {
        throw new Error(`${name} in the URL and the body differ`)
      }
      return q || fromBody
    }

    /** Run one tool-backed action through its configured tool. */
    const viaTool = (action: ToolAction, b: Parameters<typeof toolCall>[1]) => {
      const c = toolCall(action, b, tc())
      return dispatch(c.tool, c.args)
    }

    /** A pty terminal by route param. */
    const termOf = (ctx: RouteCtx): Term => {
      const t = terms.get(ctx.params?.['id'] ?? '')
      if (!t) {
        throw new Error('no such terminal')
      }
      t.lastSeen = Date.now()
      return t
    }

    await k.http.route('GET', '/', (req, res) => {
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.end(page)
    })
    for (const [name, key, type] of [
      ['xterm.js', 'js', 'text/javascript'],
      ['xterm.css', 'css', 'text/css'],
      ['addon-fit.js', 'fit', 'text/javascript'],
    ]) {
      await k.http.route('GET', `/${name}`, (req, res) => {
        if (!xterm) {
          res.statusCode = 404
          return res.end('xterm.js is not installed (npm install in the harness folder)')
        }
        res.setHeader('content-type', `${type}; charset=utf-8`)
        res.end(fs.readFileSync(xterm[key as keyof typeof xterm], 'utf8'))
      })
    }
    await k.http.route('GET', '/term-client.js', (req, res) => {
      res.setHeader('content-type', 'text/javascript; charset=utf-8')
      res.end(termClient)
    })
    route('GET', '/info', async () => ({
      ok: true,
      openIn: cfg.openIn,
      session: await session(),
      method,
      xterm: !!xterm,
      extras: method === 'tools' ? tc().extras : [],
      actions:
        method === 'tools'
          ? Object.fromEntries(
              (['list', 'open', 'close', 'clean'] as const).map((a) => [a, !!tc()[a]]),
            )
          : {},
      terms: [...terms.values()].map((t) => ({ term: t.id, target: t.target, exited: t.exited })),
      execTerms: Object.entries(state.execTerms).map(([term, t]) => ({
        term,
        target: t.target,
        cwd: t.state.cwd,
      })),
    }))
    route('GET', '/targets', async (b, ctx) => {
      if (method === 'tools') {
        const extras = queryOf(ctx)
        return viaTool('list', { extras })
      }
      return { ok: true, result: await chatSessions() }
    })
    route('POST', '/open', async (b, ctx) => {
      if (method === 'tools') {
        return viaTool('open', b)
      }
      const args: Record<string, unknown> = { target: fromUrl(ctx, 'target', b.target) }
      if (b.mode === 'pty' || b.mode === 'exec') {
        args.mode = b.mode
      }
      if (Number.isInteger(b.cols)) {
        args.cols = Math.max(10, Math.min(500, b.cols))
      }
      if (Number.isInteger(b.rows)) {
        args.rows = Math.max(4, Math.min(300, b.rows))
      }
      if (b.ephemeral === true) {
        args.ephemeral = true
      }
      return dispatch(OPEN_TOOL, args)
    })
    route('POST', '/exec', async (b) => {
      if (typeof b.cmd !== 'string' || b.cmd.length > MAX_CMD) {
        throw new Error('command missing or too long')
      }
      if (method === 'tools') {
        return viaTool('exec', b)
      }
      if (!b.cmd.trim()) {
        throw new Error('empty command')
      }
      return dispatch(EXEC_TOOL, { term: String(b.term || ''), cmd: b.cmd })
    })
    route('POST', '/cancel', async (b) => {
      if (method === 'tools') {
        return viaTool('clean', b)
      }
      const t = state.execTerms[b.term]
      if (!t) {
        throw new Error('no such exec console')
      }
      // exec cannot be aborted across the plugin pipe; reset stops the sandbox's processes
      // (the running command among them) and keeps its files, as a timeout would
      await sb().reset(t.target)
      return { ok: true }
    })
    route('POST', '/close', async (b) => {
      if (method === 'tools') {
        return viaTool('close', b)
      }
      const term = terms.get(b.term)
      if (term) {
        await term.kill()
        return { ok: true }
      }
      if (state.execTerms[b.term]) {
        delete state.execTerms[b.term]
        save()
        return { ok: true }
      }
      throw new Error('no such console')
    })
    route('POST', '/terms/:id/input', async (b, ctx) => {
      const t = termOf(ctx)
      if (typeof b.data !== 'string' || b.data.length > MAX_INPUT) {
        throw new Error(`input must be a string of at most ${MAX_INPUT} characters`)
      }
      return { ok: true, written: await t.input(b.seq, b.data) }
    })
    route('POST', '/terms/:id/resize', async (b, ctx) => {
      const cols = Math.max(10, Math.min(500, Number(b.cols) | 0))
      const rows = Math.max(4, Math.min(300, Number(b.rows) | 0))
      await termOf(ctx).resize(cols, rows)
      return { ok: true }
    })
    route('POST', '/terms/:id/ping', async (b, ctx) => {
      termOf(ctx)
      return { ok: true }
    })
    route('GET', '/terms/:id/tail', async (b, ctx) => {
      const after = Number(queryOf(ctx).after) || 0
      return { ok: true, ...termOf(ctx).tail(after) }
    })
    route('GET', '/history', async () => {
      const s = await session()
      const ev = await k.log.read(s, { kinds: ['tool_call', 'tool_result'] })
      return { ok: true, session: s, history: historyFrom(ev, execTools, cfg.historyLimit) }
    })
    // /sh <cmd> in the composer: the code-exec bash tool in the chat's own sandbox
    route('POST', '/sh', async (b, ctx) => {
      const target = await needChat(fromUrl(ctx, 'session', b.session))
      if (typeof b.cmd !== 'string' || !b.cmd.trim() || b.cmd.length > MAX_CMD) {
        throw new Error('usage: /sh <command>')
      }
      const id = `sh-${rand(6)}`
      shCalls.set(id, target)
      try {
        const r = await k.tools.dispatch(target, { id, name: 'bash', args: { command: b.cmd } })
        return { ...toReply(r), session: target }
      } finally {
        shCalls.delete(id)
      }
    })

    k.assets('ui')
    k.contribute('ui.link', { title: 'Sandbox console', href: '/api/sandbox-console/' })
    k.contribute('ui.command', {
      name: 'sh',
      args: '<command>',
      help: "run a shell command in this chat's sandbox (the bash tool, logged in the chat)",
      usage:
        "Runs one command with the `bash` tool in this chat's sandbox; output appears here.\n\n```\n/sh ls -la\n/sh pip list | grep numpy\n```",
      requiresArgs: true,
      module: 'cmd-sh.ts',
    })
    k.contribute('ui.command', {
      name: 'console',
      args: '[inline|newtab]',
      help: "a terminal in this chat's sandbox: a drawer below the chat, or the console page in a new tab",
      usage:
        '`inline` opens a small terminal in a drawer below the chat; closing it (✕) kills the terminal. `newtab` opens the console page on this chat\'s sandbox. A bare `/console` uses the default: Config → sandbox-console → "/console opens".\n\n```\n/console\n/console inline\n/console newtab\n```',
      module: 'cmd-console.ts',
    })

    // inline terminals whose page went away (tab closed, laptop asleep) without closing them
    const reaper = setInterval(
      () => {
        const old = Date.now() - cfg.ephemeralIdleS * 1000
        for (const t of terms.values()) {
          if (t.ephemeral && !t.exited && t.lastSeen < old) {
            k.logger?.info?.(
              `inline terminal ${t.id} closed: no heartbeat for ${cfg.ephemeralIdleS} s`,
            )
            t.kill().catch(() => {})
          }
        }
      },
      Math.min(10_000, Math.max(50, (cfg.ephemeralIdleS * 1000) / 3)),
    )
    reaper.unref?.()
    // openIn and ephemeralIdleS apply when saved (the rest needs a restart)
    k.settings.onChange?.((next: Record<string, unknown>) => {
      const c = checkConfig({ ...k.config, ...next })
      cfg.openIn = c.openIn
      cfg.ephemeralIdleS = c.ephemeralIdleS
    })

    k.onStop(async () => {
      clearInterval(reaper)
      for (const t of terms.values()) {
        await t.kill().catch(() => {})
      }
    })

    _test.current = { cfg, state, method, terms, session, dispatch, shCalls }
  },
}
