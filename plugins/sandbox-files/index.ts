/**
 * sandbox-files: file tools for the agent inside the sandbox workspace, with user-defined access
 * rules enforced in code (a policy that denies or asks before the tool runs, and a re-check inside
 * the tool). Edits are token-cheap: exact search/replace, SEARCH/REPLACE blocks or unified diffs,
 * validated and applied all-or-nothing. Every change is logged with before/after blobs, so
 * fs_undo can restore it.
 *
 * Example (config `plugins.config['sandbox-files']`):
 *   { "default": "rw", "rules": [{ "path": ".git/**", "access": "r" }, { "path": "*.pem", "access": "none" },
 *                                { "path": "configs/**", "access": "rw", "approve": true }] }
 * Per session, a UI can append rules: POST /api/sessions/:id/events
 *   {"kind": "sandbox-files.rules", "payload": {"rules": [{"path": "data/**", "access": "r"}]}}
 */
import { layer, ownVersion } from '../../sdk/workspace.ts'
import type { IncomingMessage } from 'node:http'
import type { PluginApi, PluginEvent, ToolContext } from '../../sdk/types.ts'
import { Access, globMatcher, normalizePath } from './access.ts'
import type { RuleSpec } from './access.ts'
import type { Change, PatchFile } from './patch.ts'
import {
  PatchError,
  applyEdits,
  applyHunks,
  createdContent,
  parsePatch,
  renderChanges,
} from './patch.ts'

const READ_TOOLS = ['fs_read', 'fs_list', 'fs_search', 'fs_rules']
const WRITE_TOOLS = ['fs_write', 'fs_edit', 'fs_patch', 'fs_delete', 'fs_move', 'fs_undo']
/** plugins.config["sandbox-files"] (limits over DEFAULTS, the access rules). */
interface Config {
  default?: string
  rules?: RuleSpec[]
  maxReadLines?: number
  maxLineChars?: number
  maxFileBytes?: number
  maxListEntries?: number
  maxSearchResults?: number
  searchExclude?: string[]
  maxUploadBytes?: number
  uploadDir?: string
  maxDiffLines?: number
}

/** A text file as read through the sandbox (`exists: false` for a missing one). */
type TextFile = { exists: false } | { exists: true; raw: Buffer; text: string; crlf: boolean }

/** One file of a change set, validated before anything is written. */
interface PlanItem {
  path: string
  op: PatchFile['op']
  before: TextFile
  after: string | null
  changes: Change[]
  notes?: string[]
}

const DEFAULTS = {
  maxReadLines: 2000,
  maxLineChars: 2000,
  maxFileBytes: 4 * 1024 * 1024,
  maxListEntries: 1000,
  maxSearchResults: 200,
  searchExclude: ['.git', 'node_modules', '__pycache__', '.venv'],
  maxUploadBytes: 100 * 1024 * 1024, // user uploads (POST /sessions/:id/upload)
  uploadDir: 'uploads',
}

/**
 * Read a raw request body into a Buffer, refusing more than `limit` bytes.
 */
function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const declared = Number(req.headers['content-length'] || 0)
  if (declared > limit) {
    return Promise.reject(
      Object.assign(new Error(`file larger than ${limit} bytes`), { status: 413 }),
    )
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > limit) {
        req.destroy()
        reject(Object.assign(new Error(`file larger than ${limit} bytes`), { status: 413 }))
      } else {
        chunks.push(c)
      }
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

/**
 * A safe file name for an upload: the last path part, no control characters, not "." or "..".
 */
export function uploadName(name: unknown): string {
  const base = (
    String(name || '')
      .split(/[\\/]/)
      .pop() ?? ''
  )
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f]/g, '')
    .trim()
  return !base || base === '.' || base === '..' ? 'upload.bin' : base.slice(0, 200)
}

/** A tool error result. */
const fail = (content: string) => ({ isError: true, content })

export default {
  /**
   * Register the tools, the access policy, the per-session rules event and the context block.
   */
  setup(k: PluginApi<Config>) {
    const sandbox = k.services.get('sandbox')
    const cfg = { ...DEFAULTS, ...(k.config || {}) }
    const base = new Access({ default: cfg.default || 'rw', rules: cfg.rules || [] })
    const blobs = k.log.blobs
    // the web UI shows a diff in the cards of the write tools (ui/diff.js)
    k.assets('ui')
    k.contribute('ui.toolcard', {
      tools: ['fs_write', 'fs_edit', 'fs_patch', 'fs_delete', 'fs_move', 'fs_undo'],
      module: 'diff.ts',
    })
    k.settings.effective(() => ({ ...cfg, ...base.toJSON() }))

    // the user's own files (the composer's attach button / drop): raw body, ?name=<file name>.
    // The container is started first (`true`), then the file is written as the container's user.
    // Not subject to the agent's access rules: the user is putting the file there.
    k.http.route(
      'POST',
      '/sessions/:id/upload',
      async (req, res, { params, query }) => {
        const id = params['id'] ?? ''
        if (!k.log.open(id)) {
          throw Object.assign(new Error(`no such session "${id}"`), { status: 404 })
        }
        const name = uploadName(query.get('name'))
        const dir = String(cfg.uploadDir || 'uploads').replace(/^\/+|\/+$/g, '')
        const data = await readBody(req, cfg.maxUploadBytes)
        const warm = await sandbox.exec({ session: id, argv: ['true'], timeoutMs: 120_000 })
        if (warm.exitCode !== 0) {
          throw new Error(`the sandbox did not start: ${(warm.stderr || warm.stdout || '').trim()}`)
        }
        const path = dir ? `${dir}/${name}` : name
        await sandbox.writeFile(id, path, data)
        k.logger.info('upload', { session: id, path, bytes: data.length })
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ path, size: data.length, workdir: await workdir() }))
      },
      'token',
    )

    /** The sandbox workdir (absolute paths under it are accepted). */
    const workdir = async (): Promise<string> =>
      (sandbox.capabilities ? (await sandbox.capabilities()).workdir : '') || '/work'
    // the workdir does not change while the plugin runs (a config change restarts the kernel);
    // the policy below is synchronous, so it is read once here
    let wd = '/work'
    void Promise.resolve()
      .then(workdir)
      .then((w) => (wd = w))
      .catch(() => {}) // ignore: '/work' stays, the sandbox's own default
    /** Normalize a model-given path (throws outside the workspace). */
    const rel = (p: unknown) => normalizePath(p, wd)

    // workspaces (optional): the chat's workspace rules are one more layer
    const workspace = k.services.optional('workspace')
    type Rules = { rules?: unknown[]; default?: unknown }
    /**
     * Effective rules of a session: config rules, then the chat's workspace rules, then the latest
     * UI-posted `sandbox-files.rules` when it is newer than the chat's workspace pick (the later
     * layer replaces the earlier one; each extends the config rules).
     */
    const acl = (session: string): Access => {
      const l = layer<Rules>(
        k.log.latest(session, 'sandbox-files.rules'),
        workspace?.resolve<Rules>(session, 'sandbox-files'),
      )
      return l.value ? base.extend(l.value.rules, l.value.default) : base
    }
    const registered = workspace?.register('sandbox-files', {
      version: ownVersion(import.meta.url),
      label: 'File access rules',
      /** `{default?, rules?: [{path, access, approve?}]}`, compiled once to check it. */
      normalize(v: unknown) {
        const o = v as Rules | null
        if (!o || typeof o !== 'object' || Array.isArray(o)) {
          throw new Error('expected {default?, rules?}')
        }
        for (const key of Object.keys(o)) {
          if (key !== 'default' && key !== 'rules') {
            throw new Error(`unknown key ${key}`)
          }
        }
        if (o.rules !== undefined && !Array.isArray(o.rules)) {
          throw new Error('rules must be a list')
        }
        base.extend(o.rules, o.default)
        return { ...(o.default !== undefined ? { default: o.default } : {}), rules: o.rules ?? [] }
      },
      /** The chat's rules as they are now, when it has its own or a workspace's. */
      snapshot: (session: string) => {
        const l = layer<Rules>(
          k.log.latest(session, 'sandbox-files.rules'),
          workspace?.resolve<Rules>(session, 'sandbox-files'),
        )
        return l.value ?? null
      },
    })
    if (registered && !registered.ok) {
      k.logger.warn(`workspaces do not manage this plugin: ${registered.reason}`)
    }

    k.events.acceptUser('sandbox-files.rules', {
      /** Reject rule sets that would not compile. */
      validate(p: { rules?: unknown; default?: unknown }) {
        if (!p || !Array.isArray(p.rules)) {
          throw new Error('payload needs rules: [{path, access: none|r|rw, approve?}]')
        }
        base.extend(p.rules, p.default)
      },
    })

    // ---- sandbox I/O
    /**
     * Read a file as text. Missing files return {exists: false}.
     *
     * @throws {Error} for binary or oversized files and access errors from the sandbox
     */
    async function readText(session: string, r: string): Promise<TextFile> {
      let f
      try {
        f = await sandbox.readFile(session, r)
      } catch (e) {
        const status = (e as { status?: number }).status
        if (status === 404) {
          return { exists: false }
        }
        throw new Error(
          status === 413
            ? `${r} is too large to read`
            : `cannot read ${r}: ${(e as Error).message}`,
        )
      }
      if (f.size > cfg.maxFileBytes) {
        throw new Error(`${r} is ${f.size} bytes, over the ${cfg.maxFileBytes}-byte limit`)
      }
      if (f.data.subarray(0, 8192).includes(0)) {
        throw new Error(`${r} is a binary file (${f.mime}, ${f.size} bytes)`)
      }
      const raw = f.data.toString('utf8')
      return {
        exists: true,
        raw: f.data,
        text: raw.replace(/\r\n/g, '\n'),
        crlf: raw.includes('\r\n'),
      }
    }

    /** Write text back, restoring CRLF line endings if the file had them. */
    const writeText = (session: string, r: string, text: string, crlf: boolean) =>
      sandbox.writeFile(session, r, crlf ? text.replace(/\n/g, '\r\n') : text)

    /** Delete a file in the sandbox (no shell: argv only). */
    async function remove(session: string, r: string) {
      const out = await sandbox.exec({ session, argv: ['rm', '-f', '--', r], timeoutMs: 30_000 })
      if (out.exitCode !== 0) {
        throw new Error(`could not delete ${r}: ${out.stderr || out.stdout}`.trim())
      }
    }

    /**
     * Log one change with before/after content blobs (null = file absent), for audit and undo.
     */
    function record(
      ctx: ToolContext,
      r: string,
      before: Buffer | string | null,
      after: Buffer | string | null,
    ) {
      k.log.append(ctx.session, 'sandbox-files.change', {
        path: r,
        before: before == null ? null : blobs.put(before),
        after: after == null ? null : blobs.put(after),
        call_id: ctx.callId,
      })
    }

    /**
     * Throw unless the session's rules allow `mode` on every path.
     */
    function guard(session: string, paths: string[], mode: 'r' | 'w') {
      const a = acl(session)
      for (const p of paths) {
        const c = a.check(p, mode)
        if (!c.ok) {
          throw new Error(`access denied: ${c.reason}`)
        }
      }
    }

    /**
     * Normalized paths a call touches (for the policy), or throws on a bad path.
     */
    function touched(
      session: string,
      call: { name: string; args?: Record<string, unknown> },
    ): { paths: string[]; mode: 'r' | 'w' } {
      const a = call.args || {}
      switch (call.name) {
        case 'fs_read':
        case 'fs_write':
        case 'fs_edit':
        case 'fs_delete':
          return { paths: [rel(a['path'])], mode: call.name === 'fs_read' ? 'r' : 'w' }
        case 'fs_list':
        case 'fs_search':
          return { paths: a['dir'] ? [rel(a['dir'])] : [], mode: 'r' }
        case 'fs_move':
          return { paths: [rel(a['from']), rel(a['to'])], mode: 'w' }
        case 'fs_patch':
          try {
            return { paths: parsePatch(a['patch']).map((f) => rel(f.path)), mode: 'w' }
          } catch (e) {
            if (e instanceof PatchError) {
              return { paths: [], mode: 'w' } // the tool reports the parse error itself
            }
            throw e
          }
        case 'fs_undo': {
          const c = lastChange(session, a['path'] ? rel(a['path']) : null)
          return { paths: c ? [c.payload.path] : [], mode: 'w' }
        }
        default:
          return { paths: [], mode: 'r' }
      }
    }

    k.policy.add({
      id: 'sandbox-files',
      /** Deny calls the rules forbid; ask before writes to paths marked `approve`. */
      check({ session, call }) {
        if (!READ_TOOLS.includes(call.name) && !WRITE_TOOLS.includes(call.name)) {
          return null
        }
        let t
        try {
          t = touched(session, call)
        } catch (e) {
          return { deny: (e as Error).message }
        }
        const a = acl(session)
        const ask: string[] = []
        for (const p of t.paths) {
          const c = a.check(p, t.mode)
          if (!c.ok) {
            return { deny: c.reason ?? `access denied: ${p}` }
          }
          if (c.approve) {
            ask.push(p)
          }
        }
        return ask.length ? { approve: `write to protected path: ${ask.join(', ')}` } : null
      },
    })

    // ---- undo bookkeeping (from the log)
    /**
     * The newest change event not yet undone (optionally for one path).
     */
    function lastChange(session: string, path: string | null): PluginEvent | null {
      const evs = k.log.readAll(session)
      const undone = new Set(
        evs.filter((e) => e.kind === 'sandbox-files.undo').map((e) => e.payload.change_seq),
      )
      for (let i = evs.length - 1; i >= 0; i--) {
        const e = evs[i] as PluginEvent
        if (
          e.kind === 'sandbox-files.change' &&
          !undone.has(e.seq) &&
          (!path || e.payload.path === path)
        ) {
          return e
        }
      }
      return null
    }

    // ---- tools
    const str = { type: 'string' }
    const pathArg = {
      type: 'string',
      description: 'Path relative to the workspace (or absolute under it)',
    }

    k.tools.register({
      name: 'fs_read',
      tier: 'READ',
      description:
        'Read lines [start, end] (1-based, inclusive) of a text file in the workspace, with line numbers. Omit start/end to read from the top (up to ' +
        cfg.maxReadLines +
        ' lines); negative start reads the last N lines; end -1 means end of file. Read only the range you need.',
      parameters: {
        type: 'object',
        required: ['path'],
        properties: { path: pathArg, start: { type: 'integer' }, end: { type: 'integer' } },
      },
      /** Numbered lines of a range. */
      async run(
        { path: p, start, end }: { path: string; start?: number; end?: number },
        ctx: ToolContext,
      ) {
        const r = rel(p)
        guard(ctx.session, [r], 'r')
        const f = await readText(ctx.session, r)
        if (!f.exists) {
          return fail(`${r} does not exist`)
        }
        const lines = f.text.endsWith('\n') ? f.text.slice(0, -1).split('\n') : f.text.split('\n')
        const total = f.text ? lines.length : 0
        let a = Number.isInteger(start) ? (start as number) : 1
        if (a < 0) {
          a = Math.max(1, total + a + 1)
        }
        a = Math.max(1, a)
        let b = Number.isInteger(end) && end !== -1 ? (end as number) : total
        b = Math.min(total, b, a + cfg.maxReadLines - 1)
        if (total === 0) {
          return { content: `${r}: empty file`, data: { path: r, start: 0, end: 0, total: 0 } }
        }
        if (a > total) {
          return fail(`${r} has ${total} lines; start ${a} is past the end`)
        }
        const w = String(b).length
        const body = lines
          .slice(a - 1, b)
          .map((l, i) => {
            const s =
              l.length > cfg.maxLineChars
                ? l.slice(0, cfg.maxLineChars) + ` …[${l.length - cfg.maxLineChars} more chars]`
                : l
            return `${String(a + i).padStart(w)}│${s}`
          })
          .join('\n')
        const more = b < total ? ` (more: lines ${b + 1}-${total})` : ''
        return {
          content: `${r} lines ${a}-${b} of ${total}${more}\n${body}`,
          data: { path: r, start: a, end: b, total },
        }
      },
    })

    k.tools.register({
      name: 'fs_list',
      tier: 'READ',
      description:
        'List files in the workspace (recursively), optionally under dir and filtered by a glob such as "**/*.py".',
      parameters: { type: 'object', properties: { dir: pathArg, glob: str } },
      /** File list filtered by access and glob. */
      async run({ dir, glob }: { dir?: string; glob?: string }, ctx: ToolContext) {
        const d = dir ? rel(dir) : ''
        guard(ctx.session, d ? [d] : [], 'r')
        const a = acl(ctx.session)
        const re = glob ? globMatcher(glob) : null
        const all = await sandbox.listFiles(ctx.session, d || '.')
        const files = all
          .map((f) => ({ ...f, path: String(f.path).replace(/^\.\//, '') }))
          .filter((f) => !d || f.path === d || f.path.startsWith(d + '/'))
          .filter((f) => a.of(f.path).access !== 'none' && (!re || re.test(f.path)))
          .sort((x, y) => x.path.localeCompare(y.path))
        const shown = files.slice(0, cfg.maxListEntries)
        const lines = shown.map(
          (f) => `${f.path}  ${f.size}${a.of(f.path).access === 'r' ? '  (read-only)' : ''}`,
        )
        if (files.length > shown.length) {
          lines.push(`… ${files.length - shown.length} more; narrow with dir or glob`)
        }
        return { content: lines.join('\n') || '(no files)', data: { files: shown } }
      },
    })

    k.tools.register({
      name: 'fs_search',
      tier: 'READ',
      description:
        'Search file contents in the workspace. Returns path:line: text. pattern is literal unless regex is true (extended regex).',
      parameters: {
        type: 'object',
        required: ['pattern'],
        properties: {
          pattern: str,
          regex: { type: 'boolean' },
          ignore_case: { type: 'boolean' },
          dir: pathArg,
          glob: { type: 'string', description: 'Only paths matching this glob, e.g. "**/*.py"' },
          max_results: { type: 'integer' },
        },
      },
      /** grep inside the sandbox (fallback: read files through the sandbox), filtered by access. */
      async run(
        {
          pattern,
          regex,
          ignore_case,
          dir,
          glob,
          max_results,
        }: {
          pattern: string
          regex?: boolean
          ignore_case?: boolean
          dir?: string
          glob?: string
          max_results?: number
        },
        ctx: ToolContext,
      ) {
        const d = dir ? rel(dir) : ''
        guard(ctx.session, d ? [d] : [], 'r')
        const a = acl(ctx.session)
        const re = glob ? globMatcher(glob) : null
        const max = Math.min(Number(max_results) || cfg.maxSearchResults, 1000)
        const ok = (p: string) => a.of(p).access !== 'none' && (!re || re.test(p))
        let hits: Array<{ path: string; line: number; text: string }> = []
        const argv = ['grep', '-rnI', regex ? '-E' : '-F']
        if (ignore_case) {
          argv.push('-i')
        }
        for (const x of cfg.searchExclude) {
          argv.push(`--exclude-dir=${x}`)
        }
        argv.push('-e', String(pattern), '--', d || '.')
        const out = await sandbox.exec({
          session: ctx.session,
          argv,
          timeoutMs: 60_000,
          signal: ctx.signal,
        })
        // 2 with output: matches, plus an unreadable file somewhere ("Permission denied")
        if (out.exitCode === 0 || out.exitCode === 1 || (out.exitCode === 2 && out.stdout)) {
          for (const line of out.stdout.split('\n')) {
            const m = line.match(/^(?:\.\/)?(.+?):(\d+):(.*)$/)
            if (m && ok(m[1] as string)) {
              hits.push({ path: m[1] as string, line: Number(m[2]), text: m[3] as string })
            }
          }
        } else if (regex) {
          // the model's regex runs only in the sandbox's grep: as a RegExp here it would run in the
          // kernel's event loop, where a nested quantifier on a long line backtracks for minutes
          const why = (out.stderr || out.stdout).trim().split('\n').slice(-2).join(' ')
          return fail(`regex search failed in the sandbox (grep exit ${out.exitCode}): ${why}`)
        } else {
          // no grep in the sandbox: read text files through the sandbox instead (literal only)
          const needle = ignore_case ? String(pattern).toLowerCase() : String(pattern)
          const test = { test: (l: string) => (ignore_case ? l.toLowerCase() : l).includes(needle) }
          for (const f of await sandbox.listFiles(ctx.session, d || '.')) {
            const p = String(f.path).replace(/^\.\//, '')
            if (
              !ok(p) ||
              f.size > cfg.maxFileBytes ||
              cfg.searchExclude.some((x) => p.split('/').includes(x))
            ) {
              continue
            }
            try {
              const t = await readText(ctx.session, p)
              if (t.exists) {
                t.text
                  .split('\n')
                  .forEach((l, i) => test.test(l) && hits.push({ path: p, line: i + 1, text: l }))
              }
            } catch {
              // binary or unreadable: skip
            }
            if (hits.length > max) {
              break
            }
          }
        }
        const total = hits.length
        hits = hits
          .slice(0, max)
          .map((h) => ({ ...h, text: h.text.length > 300 ? h.text.slice(0, 300) + '…' : h.text }))
        const lines = hits.map((h) => `${h.path}:${h.line}: ${h.text}`)
        if (total > hits.length) {
          lines.push(`… ${total - hits.length} more matches; narrow the search`)
        }
        return { content: lines.join('\n') || 'no matches', data: { matches: hits, total } }
      },
    })

    k.tools.register({
      name: 'fs_rules',
      tier: 'READ',
      description:
        'Show the access rules for this session (which paths are read-only, hidden or need approval to change).',
      parameters: { type: 'object', properties: {} },
      /** The effective rules. */
      async run(args: unknown, ctx: ToolContext) {
        const j = acl(ctx.session).toJSON()
        return { content: JSON.stringify(j, null, 1), data: j }
      },
    })

    k.tools.register({
      name: 'fs_write',
      tier: 'ACT',
      description:
        'Create a file or replace its whole content. For changes to an existing file prefer fs_edit or fs_patch (cheaper, safer).',
      parameters: {
        type: 'object',
        required: ['path', 'content'],
        properties: { path: pathArg, content: str },
      },
      /** Write a whole file. */
      async run({ path: p, content }: { path: string; content: string }, ctx: ToolContext) {
        const r = rel(p)
        if (!r) {
          return fail('path is the workspace itself')
        }
        guard(ctx.session, [r], 'w')
        const text = String(content ?? '')
        if (Buffer.byteLength(text) > cfg.maxFileBytes) {
          return fail(`content is over the ${cfg.maxFileBytes}-byte limit`)
        }
        let old: Buffer | null = null
        try {
          old = (await sandbox.readFile(ctx.session, r)).data
        } catch (e) {
          if ((e as { status?: number }).status !== 404) {
            return fail(`cannot check ${r}: ${(e as Error).message}`)
          }
        }
        await sandbox.writeFile(ctx.session, r, text)
        record(ctx, r, old, text)
        const n = text ? text.split('\n').length - (text.endsWith('\n') ? 1 : 0) : 0
        return {
          content: `${old ? 'replaced' : 'created'} ${r} (${n} lines, ${Buffer.byteLength(text)} bytes)`,
          data: { path: r, created: !old },
        }
      },
    })

    /**
     * Apply a computed change set (all files validated before any is written) and log it.
     */
    async function commit(ctx: ToolContext, plan: PlanItem[]) {
      for (const f of plan) {
        if (f.op === 'delete') {
          await remove(ctx.session, f.path)
        } else {
          await writeText(ctx.session, f.path, f.after ?? '', f.before.exists && f.before.crlf)
        }
        record(
          ctx,
          f.path,
          f.before.exists ? f.before.raw : null,
          f.op === 'delete' ? null : f.after,
        )
      }
      const parts = plan.map((f) => {
        const after = f.after ?? ''
        const head =
          f.op === 'delete'
            ? `deleted ${f.path}`
            : f.op === 'create'
              ? `created ${f.path} (${after.split('\n').length - (after.endsWith('\n') ? 1 : 0)} lines)`
              : `edited ${f.path}: ${f.changes.length} change(s), +${f.changes.reduce((s, c) => s + c.added.length, 0)} -${f.changes.reduce((s, c) => s + c.removed.length, 0)} lines`
        const notes = f.notes?.length ? `\nnote: ${f.notes.join('; ')}` : ''
        const diff =
          f.op === 'modify' ? '\n' + renderChanges(f.path, f.changes, cfg.maxDiffLines || 60) : ''
        return head + notes + diff
      })
      return {
        content: parts.join('\n\n'),
        data: {
          files: plan.map((f) => ({ path: f.path, op: f.op, changes: f.changes.length })),
        },
      }
    }

    k.tools.register({
      name: 'fs_edit',
      tier: 'ACT',
      description:
        'Edit a file by exact string replacement. Each edit: old_string (copied exactly from fs_read, without line numbers, unique in the file unless replace_all) and new_string. Several edits apply in order, all or nothing.',
      parameters: {
        type: 'object',
        required: ['path'],
        properties: {
          path: pathArg,
          edits: {
            type: 'array',
            items: {
              type: 'object',
              required: ['old_string', 'new_string'],
              properties: { old_string: str, new_string: str, replace_all: { type: 'boolean' } },
            },
          },
          old_string: { type: 'string', description: 'Shorthand for a single edit' },
          new_string: str,
          replace_all: { type: 'boolean' },
        },
      },
      /** Apply exact replacements. */
      async run(
        args: {
          path: string
          edits?: unknown
          old_string?: string
          new_string?: string
          replace_all?: boolean
        },
        ctx: ToolContext,
      ) {
        const r = rel(args.path)
        guard(ctx.session, [r], 'w')
        const edits =
          Array.isArray(args.edits) && args.edits.length
            ? args.edits
            : args.old_string != null
              ? [args]
              : []
        if (!edits.length) {
          return fail('give edits: [{old_string, new_string}] (or old_string/new_string)')
        }
        const before = await readText(ctx.session, r)
        if (!before.exists) {
          return fail(`${r} does not exist; create it with fs_write`)
        }
        try {
          const res = applyEdits(before.text, edits as Parameters<typeof applyEdits>[1])
          return await commit(ctx, [
            {
              path: r,
              op: 'modify',
              before,
              after: res.text,
              changes: res.changes,
              notes: res.notes,
            },
          ])
        } catch (e) {
          if (e instanceof PatchError) {
            return fail(`${r}: ${e.message} Nothing was changed.`)
          }
          throw e
        }
      },
    })

    k.tools.register({
      name: 'fs_patch',
      tier: 'ACT',
      description:
        'Apply a patch to one or more files, all or nothing. Formats: (1) unified diff ("--- a/path", "+++ b/path", "@@ -12,3 +12,4 @@" hunks with 2-3 context lines; line numbers are hints; /dev/null creates or deletes); (2) SEARCH/REPLACE blocks: the path on its own line, then "<<<<<<< SEARCH", the exact old lines, "=======", the new lines, ">>>>>>> REPLACE" (empty SEARCH creates the file).',
      parameters: { type: 'object', required: ['patch'], properties: { patch: str } },
      /** Validate every file's change in memory, then write them all. */
      async run({ patch }: { patch: string }, ctx: ToolContext) {
        let files: PatchFile[]
        try {
          files = parsePatch(patch)
        } catch (e) {
          if (e instanceof PatchError) {
            return fail(`patch not understood: ${e.message}`)
          }
          throw e
        }
        const plan: PlanItem[] = []
        const seen = new Set<string>()
        try {
          for (const f of files) {
            const r = rel(f.path)
            if (seen.has(r)) {
              throw new PatchError(`${r} appears twice; put all its hunks under one header`)
            }
            seen.add(r)
            guard(ctx.session, [r], 'w')
            const before = await readText(ctx.session, r)
            if (f.op === 'create') {
              if (before.exists && before.text.trim()) {
                throw new PatchError(`${r} already exists; patch it instead of creating it`)
              }
              plan.push({ path: r, op: 'create', before, after: createdContent(f), changes: [] })
              continue
            }
            if (!before.exists) {
              throw new PatchError(
                `${r} does not exist${f.op === 'modify' ? ' (use /dev/null as the old side to create it)' : ''}`,
              )
            }
            if (f.op === 'delete') {
              plan.push({ path: r, op: 'delete', before, after: null, changes: [] })
              continue
            }
            try {
              const res = f.hunks
                ? applyHunks(before.text, f.hunks)
                : applyEdits(before.text, f.edits || [])
              plan.push({
                path: r,
                op: 'modify',
                before,
                after: res.text,
                changes: res.changes,
                notes: res.notes,
              })
            } catch (e) {
              if (e instanceof PatchError) {
                e.message = `${r}: ${e.message}`
              }
              throw e
            }
          }
        } catch (e) {
          if (e instanceof PatchError) {
            return fail(`${e.message}\nNothing was changed.`)
          }
          throw e
        }
        return commit(ctx, plan)
      },
    })

    k.tools.register({
      name: 'fs_delete',
      tier: 'ACT',
      description: 'Delete a file in the workspace (can be undone with fs_undo).',
      parameters: { type: 'object', required: ['path'], properties: { path: pathArg } },
      /** Delete one file. */
      async run({ path: p }: { path: string }, ctx: ToolContext) {
        const r = rel(p)
        guard(ctx.session, [r], 'w')
        let f
        try {
          f = await sandbox.readFile(ctx.session, r)
        } catch (e) {
          return fail(
            (e as { status?: number }).status === 404
              ? `${r} does not exist`
              : `cannot delete ${r}: ${(e as Error).message}`,
          )
        }
        await remove(ctx.session, r)
        record(ctx, r, f.data, null)
        return `deleted ${r}`
      },
    })

    k.tools.register({
      name: 'fs_move',
      tier: 'ACT',
      description:
        'Move or rename a file in the workspace. Fails if the target exists unless overwrite is true.',
      parameters: {
        type: 'object',
        required: ['from', 'to'],
        properties: { from: pathArg, to: pathArg, overwrite: { type: 'boolean' } },
      },
      /** Copy through the sandbox, then delete the source (binary-safe; both sides logged). */
      async run(
        { from, to, overwrite }: { from: string; to: string; overwrite?: boolean },
        ctx: ToolContext,
      ) {
        const a = rel(from)
        const b = rel(to)
        if (!a || !b || a === b) {
          return fail('from and to must be different files')
        }
        guard(ctx.session, [a, b], 'w')
        let src
        try {
          src = await sandbox.readFile(ctx.session, a)
        } catch (e) {
          return fail(
            (e as { status?: number }).status === 404
              ? `${a} does not exist`
              : `cannot read ${a}: ${(e as Error).message}`,
          )
        }
        let dst = null
        try {
          dst = await sandbox.readFile(ctx.session, b)
        } catch (e) {
          if ((e as { status?: number }).status !== 404) {
            return fail(`cannot check ${b}: ${(e as Error).message}`)
          }
        }
        if (dst && !overwrite) {
          return fail(`${b} exists; set overwrite to replace it`)
        }
        await sandbox.writeFile(ctx.session, b, src.data)
        record(ctx, b, dst ? dst.data : null, src.data)
        await remove(ctx.session, a)
        record(ctx, a, src.data, null)
        return `moved ${a} -> ${b}`
      },
    })

    k.tools.register({
      name: 'fs_undo',
      tier: 'ACT',
      description:
        'Undo the most recent change made by the fs_ tools (optionally the most recent one to path). Repeat to go further back. Refuses if the file was changed since by other means (e.g. bash), unless force is true.',
      parameters: { type: 'object', properties: { path: pathArg, force: { type: 'boolean' } } },
      /** Restore the before-content of the newest change not yet undone. */
      async run({ path: p, force }: { path?: string; force?: boolean }, ctx: ToolContext) {
        const c = lastChange(ctx.session, p ? rel(p) : null)
        if (!c) {
          return fail(p ? `no change to ${rel(p)} to undo` : 'nothing to undo')
        }
        const { path: r, before, after } = c.payload
        guard(ctx.session, [r], 'w')
        let cur: Buffer | null = null
        try {
          cur = (await sandbox.readFile(ctx.session, r)).data
        } catch (e) {
          if ((e as { status?: number }).status !== 404) {
            throw e
          }
        }
        const curSha = cur == null ? null : blobs.put(cur)
        if (curSha !== after && !force) {
          return fail(
            `${r} changed after that edit (by something other than the fs_ tools); set force to restore anyway`,
          )
        }
        if (before == null) {
          if (cur != null) {
            await remove(ctx.session, r)
          }
        } else {
          await sandbox.writeFile(ctx.session, r, blobs.get(before))
        }
        k.log.append(ctx.session, 'sandbox-files.undo', {
          change_seq: c.seq,
          path: r,
          call_id: ctx.callId,
        })
        return before == null
          ? `undid creation of ${r} (deleted)`
          : `restored ${r} to its content before change #${c.seq}`
      },
    })

    k.context.add({
      id: 'sandbox-files',
      requiresTools: true,
      /** How to use the file tools, and the session's access rules. */
      system: (session: string) => {
        const j = acl(session).toJSON()
        const special = j.rules.filter((r) => r.access !== 'rw' || r.approve)
        const rules = special.length
          ? special
              .map(
                (r) =>
                  `${r.path}: ${r.access === 'none' ? 'hidden' : r.access === 'r' ? 'read-only' : 'writes need user approval'}`,
              )
              .join('; ')
          : 'no restrictions'
        return `File tools for the workspace (${wd}): fs_read (line ranges), fs_list, fs_search, fs_write, fs_edit, fs_patch, fs_delete, fs_move, fs_undo, fs_rules.
- Read only the lines you need (fs_search to locate, then fs_read with start/end).
- Change existing files with fs_edit (exact old_string copied from fs_read, without the line-number prefix) or fs_patch (unified diff or SEARCH/REPLACE blocks); use fs_write only for new files or full rewrites. Edits are all-or-nothing; on an error re-read the lines and retry.
- Prefer these tools over sed/heredocs in bash. Default access: ${j.default}; ${rules}.`
      },
    })
  },
}
