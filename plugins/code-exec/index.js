/**
 * code-exec plugin: gives the agent `run_code` and `bash` tools that run inside the sandbox
 * service, and serves the files the sandbox wrote.
 *
 * Example:
 *   run_code  {"language":"python","code":"print(1+1)"}  -> "exit code: 0 ... --- stdout ---\n2"
 *   bash      {"command":"pip install requests"}
 *   GET /api/code-exec/file?session=<id>&path=plot.png&token=<token>   (image, html preview, ...)
 */
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { fail } from '../../kernel/util.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const RUNTIMES = JSON.parse(fs.readFileSync(path.join(HERE, 'runtimes.json'), 'utf8'))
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
 *
 * @param {string} s
 * @returns {string}
 */
const cut = (s) =>
  s.length > MODEL_CAP ? s.slice(0, MODEL_CAP) + `\n…[truncated ${s.length - MODEL_CAP} chars]` : s

/**
 * Build the text the model sees for a finished execution (exit code, stdout, stderr, files).
 *
 * @param {object} r  result of sandbox.exec
 * @param {string} [extra]  text appended to the first line, e.g. " [python]"
 * @returns {string}
 */
function format(r, extra = '') {
  const parts = [
    `exit code: ${r.exitCode}${r.timedOut ? ' (TIMED OUT; the sandbox was restarted, files are kept)' : r.aborted ? ' (cancelled)' : ''} (${((r.durationMs || 0) / 1000).toFixed(1)}s)${extra}`,
  ]
  if (r.stdout) {
    parts.push('--- stdout ---\n' + cut(r.stdout))
  }
  if (r.stderr) {
    parts.push('--- stderr ---\n' + cut(r.stderr))
  }
  if (r.truncated) {
    parts.push('(output was truncated)')
  }
  if (r.files?.length) {
    parts.push(
      '--- files written/changed in /work ---\n' +
        r.files.map((f) => `${f.path} (${f.size} bytes)`).join('\n'),
    )
  }
  return parts.join('\n')
}

export default {
  /**
   * Plugin entry point: registers the tools, the context block and the HTTP routes.
   *
   * @param {object} k  kernel API object
   */
  setup(k) {
    const sandbox = k.services.get('sandbox')
    const egress = k.services.optional('egress')

    /**
     * Convert a sandbox result into a tool result (text for the model, data for the UI).
     *
     * @param {object} r
     * @param {string} [extra]
     * @returns {{content: string, isError: boolean, aborted: boolean, data: object}}
     */
    const result = (r, extra) => ({
      content: format(r, extra),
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
    const secs = (v) => (Number.isFinite(v) && v > 0 ? Math.round(v * 1000) : undefined)

    k.tools.register({
      name: 'run_code',
      tier: 'ACT',
      description:
        'Run a program in the sandbox. Languages: python, js, jsx, ts, tsx (Node), react (bundles a component into a live preview shown to the user). Returns stdout, stderr, exit code and files written to /work.',
      parameters: {
        type: 'object',
        required: ['language', 'code'],
        properties: {
          language: { type: 'string', enum: Object.keys(RUNTIMES) },
          code: { type: 'string', description: 'Complete program source' },
          timeout_seconds: { type: 'number', description: 'Optional limit (default 60 s)' },
        },
      },
      /** Write the code to a file in /work and run it with the language's interpreter. */
      async run({ language, code, timeout_seconds }, ctx) {
        const rt = RUNTIMES[language]
        const r = await sandbox.exec({
          session: ctx.session,
          argv: rt.argv,
          files: { [rt.file]: code },
          timeoutMs: secs(timeout_seconds),
          onOutput: ctx.emit,
          signal: ctx.signal,
        })
        return result(r, ` [${language}]`)
      },
    })

    k.tools.register({
      name: 'bash',
      tier: 'ACT',
      description:
        'Run a bash command in the sandbox (cwd /work, persistent between calls). Use it for pip/npm installs, git, curl, file inspection, running scripts.',
      parameters: {
        type: 'object',
        required: ['command'],
        properties: {
          command: { type: 'string' },
          timeout_seconds: { type: 'number', description: 'Optional limit (default 60 s)' },
        },
      },
      /** Run `bash -c <command>` in /work. */
      async run({ command, timeout_seconds }, ctx) {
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
      system: () => {
        const net = egress
          ? `Network: the sandbox has no direct internet. Only these domains are reachable (through a proxy that pip, npm, curl and git honour): ${egress.list().join(', ') || '(none)'}. To reach another domain call egress_allow (the user must approve).`
          : 'Network: none.'
        return `You can run code with the run_code and bash tools in a sandbox container (Debian, Python 3, Node 22, git, curl, jq). ${net}
- /work is your persistent workspace for this chat (HOME is /work/.home): files and "pip install" / "npm install -g" results survive between calls. Processes do not survive a timeout or Stop.
- python: numpy, pandas, matplotlib, scipy, sympy preinstalled; save plots with plt.savefig('plot.png') and the user sees them.
- js / jsx / ts / tsx run with Node 22 (via tsx). react and react-dom are installed; react: provide a component as the default export, it is bundled into preview.html and shown to the user as a live preview (only react and react-dom, no CDN imports).
- Default time limit 60 s per call. Print results to stdout; stdout, stderr and the files written are returned to you. Prefer small, focused programs.`
      },
    })

    // GET -> sandbox health (backend, problems, warnings) for the UI
    k.http.route('GET', '/health', async (req, res) => {
      const h = await sandbox.health().catch((e) => ({ ok: false, problems: [e.message] }))
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(h))
    })

    // Files the sandbox wrote, for the UI (images inline, html previews in a sandboxed iframe)
    k.http.route(
      'GET',
      '/file',
      async (req, res, { query }) => {
        try {
          const f = await sandbox.readFile(query.get('session'), query.get('path'))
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
                  'Content-Disposition': `attachment; filename="${path.basename(f.abs).replace(/"/g, '')}"`,
                }
              : {}),
          })
          fs.createReadStream(f.abs).pipe(res)
        } catch (e) {
          fail(res, e.status || 400, e.message)
        }
      },
      { auth: 'query' },
    )
  },
}
