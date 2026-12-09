/**
 * code-exec plugin: gives the agent `run_code` and `bash` tools that run inside the sandbox
 * service, and serves the files the sandbox wrote.
 *
 * Example:
 *   run_code  {"language":"python","code":"print(1+1)"}  -> "exit code: 0 ... --- stdout ---\n2"
 *   bash      {"command":"pip install requests"}
 *   GET /api/code-exec/file?session=<id>&path=plot.png   (image, html preview, ...; sign-in cookie)
 */
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { fail } from '../../kernel/util.ts'
import type { ExecResult } from '../../sdk/services.ts'
import type { PluginApi, PluginToolSpec, ToolContext } from '../../sdk/types.ts'

/** plugins.config["code-exec"] */
interface Config {
  /** characters of program output shown to the model */
  modelCap?: number
  /** which tools to offer (dropping bash keeps the model to run_code) */
  tools?: string[]
}

/** runtimes.json: per language, the file the code goes to and the command that runs it. */
type Runtimes = Record<string, { file: string; argv: string[] }>

const HERE = path.dirname(fileURLToPath(import.meta.url))
const RUNTIMES: Runtimes = JSON.parse(fs.readFileSync(path.join(HERE, 'runtimes.json'), 'utf8'))
/** Default characters of program output shown to the model (config `modelCap`). */
const MODEL_CAP = 8000

const SERVABLE = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/svg+xml',
  'text/html',
  'text/plain',
  'text/csv',
  'application/json',
  'application/pdf',
])
// Files written by sandboxed (untrusted) code are served from the app's origin, so they get a CSP
// `sandbox` (opaque origin: no cookies/storage/API access) and no network at all.
const FILE_CSP =
  "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:"

/**
 * Shorten long output for the model.
 */
const cut = (s: string, cap = MODEL_CAP) =>
  s.length > cap ? s.slice(0, cap) + `\n…[truncated ${s.length - cap} chars]` : s

/**
 * Build the text the model sees for a finished execution (exit code, stdout, stderr, files).
 */
function format(r: ExecResult, extra = '', cap = MODEL_CAP): string {
  const parts = [
    `exit code: ${r.exitCode}${r.timedOut ? ' (TIMED OUT; the sandbox was restarted, files are kept)' : r.aborted ? ' (cancelled)' : ''} (${((r.durationMs || 0) / 1000).toFixed(1)}s)${extra}`,
  ]
  if (r.stdout) {
    parts.push('--- stdout ---\n' + cut(r.stdout, cap))
  }
  if (r.stderr) {
    parts.push('--- stderr ---\n' + cut(r.stderr, cap))
  }
  if (r.truncated) {
    parts.push('(output was truncated)')
  }
  if (r.files?.length) {
    parts.push(
      '--- files written/changed ---\n' +
        r.files.map((f) => `${f.path} (${f.size} bytes)`).join('\n'),
    )
  }
  return parts.join('\n')
}

export default {
  /**
   * Plugin entry point: registers the tools, the context block and the HTTP routes.
   */
  setup(k: PluginApi<Config>) {
    const sandbox = k.services.get('sandbox')
    const egress = k.services.optional('egress')
    // config `tools`: which tools to offer (dropping bash keeps the model to run_code)
    const offered = new Set(k.config?.tools || ['run_code', 'bash'])
    k.settings.effective(() => ({ modelCap: MODEL_CAP, tools: [...offered], ...k.config }))
    /** Register a tool if config `tools` offers it. */
    const offer = (spec: PluginToolSpec) => {
      if (offered.has(spec.name)) {
        k.tools.register(spec)
      }
    }

    /**
     * Convert a sandbox result into a tool result (text for the model, data for the UI).
     */
    const result = (r: ExecResult, extra?: string) => ({
      content: format(r, extra, Number(k.config?.modelCap) || MODEL_CAP),
      isError: r.exitCode !== 0 || r.timedOut,
      aborted: r.aborted,
      data: {
        stdout: r.stdout,
        stderr: r.stderr,
        exitCode: r.exitCode,
        durationMs: r.durationMs,
        files: r.files,
        truncated: r.truncated,
        timedOut: r.timedOut,
      },
    })
    /** Seconds (from the model) -> milliseconds, or undefined for the default. */
    const secs = (v: unknown) =>
      typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v * 1000) : undefined

    offer({
      name: 'run_code',
      tier: 'ACT',
      description:
        'Run a program in the sandbox. Languages: python, js, jsx, ts, tsx (Node), react (bundles a component into a live preview shown to the user). Returns stdout, stderr, exit code and the files it wrote in the working folder.',
      parameters: {
        type: 'object',
        required: ['language', 'code'],
        properties: {
          language: { type: 'string', enum: Object.keys(RUNTIMES) },
          code: { type: 'string', description: 'Complete program source' },
          timeout_seconds: { type: 'number', description: 'Optional limit (default 60 s)' },
        },
      },
      /** Write the code into the sandbox's workdir (through the sandbox) and run it there. */
      async run(
        {
          language,
          code,
          timeout_seconds,
        }: { language: string; code: string; timeout_seconds?: number },
        ctx: ToolContext,
      ) {
        const rt = RUNTIMES[language]
        if (!rt) {
          return { isError: true, content: `unknown language "${language}"` }
        }
        await sandbox.writeFile(ctx.session, rt.file, code)
        const r = await sandbox.exec({
          session: ctx.session,
          argv: rt.argv,
          timeoutMs: secs(timeout_seconds),
          onOutput: ctx.emit,
          signal: ctx.signal,
        })
        return result(r, ` [${language}]`)
      },
    })

    offer({
      name: 'bash',
      tier: 'ACT',
      description:
        'Run a bash command in the sandbox (in its working folder, which persists between calls). Use it for pip/npm installs, git, curl, file inspection, running scripts.',
      parameters: {
        type: 'object',
        required: ['command'],
        properties: {
          command: { type: 'string' },
          timeout_seconds: { type: 'number', description: 'Optional limit (default 60 s)' },
        },
      },
      /** Run `bash -c <command>` in the sandbox's working folder. */
      async run(
        { command, timeout_seconds }: { command: string; timeout_seconds?: number },
        ctx: ToolContext,
      ) {
        const r = await sandbox.exec({
          session: ctx.session,
          argv: ['bash', '-c', command],
          timeoutMs: secs(timeout_seconds),
          onOutput: ctx.emit,
          signal: ctx.signal,
        })
        return result(r)
      },
    })

    k.context.add({
      id: 'code-exec',
      requiresTools: true,
      /** Describes the sandbox (and the reachable domains) to the model. */
      system: async () => {
        const net = egress
          ? `Network: the sandbox has no direct internet. Only these domains are reachable (through a proxy that pip, npm, curl and git honour): ${(await egress.list()).join(', ') || '(none)'}. To reach another domain call egress_allow (the user must approve).`
          : 'Network: none.'
        const cap = sandbox.capabilities
          ? await sandbox.capabilities()
          : { workdir: '/work', persistentFiles: true }
        const files = cap.persistentFiles
          ? `${cap.workdir} is your workspace for this chat: files there survive between calls.`
          : `${cap.workdir} is your working folder; files there may be lost when the sandbox restarts.`
        return `You can run code with the run_code and bash tools in a sandbox (Python 3, Node, git, curl, jq). ${net}
- ${files} Processes do not survive a timeout or Stop.
- python: numpy, pandas, matplotlib, scipy, sympy preinstalled; save plots with plt.savefig('plot.png') and the user sees them.
- js / jsx / ts / tsx run with Node 22 (via tsx). react and react-dom are installed; react: provide a component as the default export, it is bundled into preview.html and shown to the user as a live preview (only react and react-dom, no CDN imports).
- Default time limit 60 s per call. Print results to stdout; stdout, stderr and the files written are returned to you. Prefer small, focused programs.`
      },
    })

    // GET -> sandbox health (backend, problems, warnings) for the UI
    k.http.route('GET', '/health', async (req, res) => {
      const h = await sandbox.health().catch((e: Error) => ({ ok: false, problems: [e.message] }))
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(h))
    })

    // Files the sandbox wrote, for the UI (images inline, html previews in a sandboxed iframe)
    k.http.route(
      'GET',
      '/file',
      async (req, res, { query }) => {
        try {
          const rel = query.get('path') ?? ''
          const f = await sandbox.readFile(query.get('session') ?? '', rel)
          if (f.size > 10 * 1024 * 1024) {
            return fail(res, 404, 'Not found')
          }
          const type = SERVABLE.has(f.mime) ? f.mime : 'application/octet-stream'
          res.writeHead(200, {
            'Content-Type': type.startsWith('text/') ? `${type}; charset=utf-8` : type,
            'Content-Length': f.size,
            'Content-Security-Policy': FILE_CSP,
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'no-store',
            ...(type === 'application/octet-stream'
              ? {
                  'Content-Disposition': `attachment; filename="${path.posix.basename(String(rel)).replace(/["\r\n]/g, '')}"`,
                }
              : {}),
          })
          res.end(f.data)
        } catch (e) {
          fail(res, (e as { status?: number }).status || 400, (e as Error).message)
        }
      },
      // the sign-in cookie, not ?token=: a preview's own scripts can read its URL (location.href)
      { auth: 'token' },
    )
  },
}
