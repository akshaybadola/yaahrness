/**
 * sandbox-git plugin: git repositories between the host and the sandbox, one direction at a time.
 *
 * - In: `repo_import` (tool, always asks the user) or the UI copies ONE branch of a host repo under
 *   a configured root into the session's workspace (a fresh single-branch clone without remote,
 *   hooks or host config; optionally shallow). Importing again fetches the branch's new commits
 *   into `refs/remotes/host/<branch>`.
 * - Out: `repo_export` (tool) snapshots a workspace repo — commits since the import plus uncommitted
 *   changes, without touching its working tree — as a git bundle and a patch, stored as blobs and
 *   logged as a `sandbox-git.export` event.
 * - Back on the host only by the user: `POST /api/sandbox-git/sessions/:id/apply` fetches an export
 *   into the host repo as a NEW branch (working tree and existing branches untouched).
 *
 * Example:
 *   repo_import {"root": "src", "path": "lm_scorer", "branch": "main", "depth": 50}   -> /work/lm_scorer
 *   repo_export {"name": "lm_scorer"}   -> event sandbox-git.export {repo, base, head, commits, bundle, patch}
 *   POST /api/sandbox-git/sessions/<s>/apply {"seq": 42}   -> branch agent/<s8>-42 in ~/src/lm_scorer
 */
import { ownVersion } from '../../sdk/workspace.ts'
import { checkRelative } from '../../sdk/roots.ts'
import type { ServerResponse } from 'node:http'
import type { RootsSetting } from '../../sdk/roots.ts'
import type { PluginApi, PluginEvent, ToolContext } from '../../sdk/types.ts'
import {
  applyBundle,
  bundleSince,
  checkBranch,
  checkName,
  packRepo,
  parseRoots,
  resolveRepo,
  resolveUnder,
} from './host.ts'
import { EXPORT_SH, GIT_ENV, UNPACK_SH, UPDATE_SH, parseExport } from './sandbox.ts'

/** plugins.config["sandbox-git"] */
interface Config {
  roots?: RootsSetting
  maxMB?: number
  depth?: number
}

/** `sandbox-git.repo` payload: where a workspace repo came from. */
interface RepoPayload {
  name: string
  root: string
  path: string
  branch: string
  base: string
  depth: number
  update: boolean
  tip?: string
  unchanged?: boolean
  /** set when a workspace asked for the import: `workspace:<id>` */
  via?: string
}

/** The `sandbox-git` section of a workspace: repos imported when a chat picks it. */
interface WsRepos {
  repos?: Array<{ root: string; path: string; name?: string; branch?: string; depth?: number }>
}

/** Import arguments (tool or UI). */
interface ImportArgs {
  root?: unknown
  path?: unknown
  name?: unknown
  branch?: unknown
  depth?: unknown
  /** set for imports a workspace asks for */
  via?: unknown
}

/** Send a JSON response. */
const sendJson = (res: ServerResponse, body: unknown, status = 200) => {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

/** Folder name for an imported repo: the last path component. */
const defaultName = (rel: string, root: string): string =>
  (rel.split('/').filter(Boolean).pop() || root).replace(/[^A-Za-z0-9._-]/g, '_')

export default {
  /**
   * Plugin entry point: tools, routes, context block.
   */
  setup(k: PluginApi<Config>) {
    const sandbox = k.services.get('sandbox')
    const roots = parseRoots(k.config.roots)
    let maxBytes = (k.config.maxMB || 200) * 1024 * 1024
    let defaultDepth = k.config.depth || 0
    // depth and maxMB apply live (plugin.json apply: live); roots are baked into the tool
    // description, so changing them needs a restart
    k.settings.onChange((config: Config) => {
      maxBytes = (config.maxMB || 200) * 1024 * 1024
      defaultDepth = config.depth || 0
    })
    k.settings.effective(() => ({
      roots: Object.fromEntries(roots),
      maxMB: maxBytes / 1048576,
      depth: defaultDepth,
    }))

    /** Run a script in the sandbox; throws with its stderr unless the exit code is allowed. */
    const sh = async (
      session: string,
      script: string,
      args: string[],
      { ok = [0], signal }: { ok?: Array<number | null>; signal?: AbortSignal | undefined } = {},
    ) => {
      const r = await sandbox.exec({
        session,
        argv: ['sh', '-c', script, 'sh', ...args],
        env: GIT_ENV,
        timeoutMs: 300_000,
        signal,
      })
      if (r.aborted) {
        throw new Error('stopped')
      }
      if (!ok.includes(r.exitCode)) {
        throw new Error(
          (r.stderr || r.stdout || `exit ${r.exitCode}`).trim().split('\n').slice(-3).join(' '),
        )
      }
      return r
    }

    /**
     * Events this plugin wrote (the kernel stamps `origin`; older events have none). Another
     * plugin's `sandbox-git.*` events must not steer an import base or a host-side apply.
     */
    const own = (e: PluginEvent) => e.origin === undefined || e.origin === k.id
    /** Newest `sandbox-git.repo` event of a workspace repo in this session (along its branch). */
    const repoEvent = (session: string, name: string): PluginEvent<RepoPayload> | null =>
      k.log
        .readAll(session)
        .filter((e) => e.kind === 'sandbox-git.repo' && own(e) && e.payload.name === name)
        .at(-1) || null

    /**
     * Import (or update) a host repo branch into the session's workspace.
     */
    async function importRepo(
      session: string,
      a: ImportArgs,
      actor: string,
      signal?: AbortSignal,
    ): Promise<RepoPayload> {
      const repo = await resolveRepo(roots, a.root, a.path ?? '')
      const name = checkName(a.name || defaultName(repo.path, repo.root))
      const prev = repoEvent(session, name)
      const sameOrigin = prev && prev.payload.root === repo.root && prev.payload.path === repo.path
      if (prev && !sameOrigin) {
        throw new Error(
          `${name} in the workspace came from ${prev.payload.root}:${prev.payload.path}; choose another name`,
        )
      }
      const exists = (await sh(session, 'test -d "$1/.git"', [name], { ok: [0, 1] })).exitCode === 0
      let payload: RepoPayload
      if (exists && sameOrigin && prev) {
        const branch = checkBranch(a.branch || prev.payload.branch)
        const u = await bundleSince(repo.host, branch, prev.payload.base)
        if (!u) {
          return { ...prev.payload, update: true, unchanged: true }
        }
        if (u.bundle.length > maxBytes) {
          throw new Error(
            `update is ${(u.bundle.length / 1048576).toFixed(0)} MB (limit ${maxBytes / 1048576} MB)`,
          )
        }
        await sandbox.writeFile(session, '.harness/in.bundle', u.bundle)
        const r = await sh(session, UPDATE_SH, [name, branch], { signal })
        payload = {
          name,
          root: repo.root,
          path: repo.path,
          branch,
          base: u.base,
          depth: prev.payload.depth,
          update: true,
          tip: r.stdout.trim(),
        }
      } else if (exists) {
        throw new Error(`${name} already exists in the workspace; choose another name`)
      } else {
        const depth = typeof a.depth === 'number' ? a.depth : defaultDepth
        const pack = await packRepo(repo.host, { branch: a.branch, depth })
        if (pack.tar.length > maxBytes) {
          throw new Error(
            `${repo.root}:${repo.path} packs to ${(pack.tar.length / 1048576).toFixed(0)} MB (limit ${maxBytes / 1048576} MB); try a depth`,
          )
        }
        await sandbox.writeFile(session, '.harness/in.tar', pack.tar)
        const r = await sh(session, UNPACK_SH, [name, pack.branch], { signal })
        payload = {
          name,
          root: repo.root,
          path: repo.path,
          branch: pack.branch,
          base: pack.base,
          depth: depth || 0,
          update: false,
          tip: r.stdout.trim(),
        }
      }
      if (typeof a.via === 'string') {
        payload.via = a.via
      }
      k.log.append(session, 'sandbox-git.repo', payload, { actor })
      return payload
    }

    /**
     * Export a workspace repo: commits since its base plus uncommitted changes.
     */
    async function exportRepo(
      session: string,
      name: unknown,
      actor: string,
      signal?: AbortSignal,
    ): Promise<PluginEvent | null> {
      const repo = checkName(name)
      const origin = repoEvent(session, repo)?.payload
      const base = origin?.base || ''
      const r = await sh(session, EXPORT_SH, [repo, base], { ok: [0, 4], signal })
      if (r.exitCode === 4) {
        return null
      }
      try {
        const info = parseExport(String((await sandbox.readFile(session, '.harness/out.txt')).data))
        const bundle = (await sandbox.readFile(session, '.harness/out.bundle')).data
        const patch = (await sandbox.readFile(session, '.harness/out.patch')).data
        const payload = {
          repo,
          origin: origin ? { root: origin.root, path: origin.path, branch: origin.branch } : null,
          base: base || null,
          ...info,
          bundle: k.log.blobs.put(bundle),
          patch: k.log.blobs.put(patch),
          bytes: { bundle: bundle.length, patch: patch.length },
        }
        return k.log.append(session, 'sandbox-git.export', payload, { actor })
      } finally {
        await sh(session, 'rm -f .harness/out.bundle .harness/out.patch .harness/out.txt', [])
      }
    }

    k.tools.register({
      name: 'repo_import',
      description:
        "Copy one branch of a git repository on the user's machine into your workspace (a fresh clone of that branch only; the user is asked first). " +
        "Calling it again for the same repo fetches the branch's new commits into refs/remotes/host/<branch> (rebase or merge yourself). " +
        `Roots: ${[...roots.keys()].join(', ') || '(none configured)'}.`,
      parameters: {
        type: 'object',
        properties: {
          root: { type: 'string', description: 'configured root name' },
          path: { type: 'string', description: 'repo folder relative to the root' },
          name: {
            type: 'string',
            description: 'folder name in the workspace (default: last path part)',
          },
          branch: { type: 'string', description: 'default: the branch checked out on the host' },
          depth: { type: 'integer', description: 'shallow history (commits); 0 = full' },
        },
        required: ['root', 'path'],
      },
      tier: 'APPROVE',
      timeoutMs: 600_000,
      /** Import, then report what arrived. */
      async run(args: ImportArgs, ctx: ToolContext) {
        const p = await importRepo(ctx.session, args, 'agent', ctx.signal)
        if (p.unchanged) {
          return `${p.name}: no new commits on ${p.branch}.`
        }
        return p.update
          ? `Fetched new commits of ${p.branch} into ${p.name} at refs/remotes/host/${p.branch} (${p.tip}). Rebase or merge onto it yourself.`
          : `Imported ${p.root}:${p.path} branch ${p.branch} into ./${p.name}${p.depth ? ` (last ${p.depth} commits)` : ''}: ${p.tip}`
      },
    })

    k.tools.register({
      name: 'repo_export',
      description:
        'Hand your changes in a workspace git repo to the user: commits since it was imported plus any uncommitted changes (your working tree and branches are left as they are). ' +
        "The user reviews the patch and may apply it on their machine as a new branch. You cannot write to the user's machine yourself.",
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: 'repo folder in the workspace' } },
        required: ['name'],
      },
      tier: 'READ',
      timeoutMs: 300_000,
      /** Export and summarise. */
      async run(args: { name: string }, ctx: ToolContext) {
        const e = await exportRepo(ctx.session, args.name, 'agent', ctx.signal)
        if (!e) {
          return `${args.name}: nothing to export (no changes since it was imported).`
        }
        const p = e.payload
        return {
          content: `Exported ${p.repo}: ${p.commits.length} commit(s)${p.uncommitted ? ' incl. uncommitted changes' : ''}; ${p.stat || 'no file changes'}. The user can review and apply it.`,
          data: { export: e.seq },
        }
      },
    })

    // ---- workspaces (optional): the repos of a chat's workspace are imported when it is picked ----
    const workspace = k.services.optional('workspace')
    const registered = workspace?.register('sandbox-git', {
      version: ownVersion(import.meta.url),
      label: 'Repos to import',
      /** `{repos: [{root, path, name?, branch?, depth?}]}`, checked against the configured roots. */
      normalize(v: unknown) {
        const o = v as WsRepos | null
        if (!o || typeof o !== 'object' || Array.isArray(o) || !Array.isArray(o.repos)) {
          throw new Error('expected {repos: [{root, path, name?, branch?, depth?}]}')
        }
        if (Object.keys(o).some((key) => key !== 'repos')) {
          throw new Error('unknown key (only "repos")')
        }
        const names = new Set<string>()
        const repos = o.repos.map((r) => {
          if (
            !r ||
            typeof r.root !== 'string' ||
            !roots.has(r.root) ||
            typeof r.path !== 'string'
          ) {
            throw new Error(
              `repo needs a configured root (${[...roots.keys()].join(', ') || 'none'}) and a path`,
            )
          }
          checkRelative(r.path)
          const name = checkName(r.name || defaultName(r.path, r.root))
          if (names.has(name)) {
            throw new Error(`two repos named ${name}; set "name"`)
          }
          names.add(name)
          if (r.branch !== undefined) {
            checkBranch(r.branch)
          }
          if (r.depth !== undefined && !(Number.isInteger(r.depth) && r.depth >= 0)) {
            throw new Error('depth must be a whole number (0 = full history)')
          }
          return {
            root: r.root,
            path: r.path,
            ...(r.name ? { name: r.name } : {}),
            ...(r.branch ? { branch: r.branch } : {}),
            ...(r.depth !== undefined ? { depth: r.depth } : {}),
          }
        })
        return { repos }
      },
      /** The repos imported into this chat now. */
      snapshot(session: string) {
        const seen = new Map<string, RepoPayload>()
        for (const e of k.log.readAll(session)) {
          if (e.kind === 'sandbox-git.repo' && own(e)) {
            seen.set(e.payload.name, e.payload)
          }
        }
        const repos = [...seen.values()].map((p) => ({
          root: p.root,
          path: p.path,
          name: p.name,
          branch: p.branch,
          ...(p.depth ? { depth: p.depth } : {}),
        }))
        return repos.length ? { repos } : null
      },
    })
    if (registered && !registered.ok) {
      k.logger.warn(`workspaces do not manage this plugin: ${registered.reason}`)
    }
    if (workspace) {
      // picking a workspace is the user's own act (only the UI can post it): import its repos, one
      // line in the chat says what arrived and what failed
      k.events.on('workspace.select', async (e: PluginEvent) => {
        if (e.actor !== 'user' || e.origin) {
          return
        }
        const want = workspace.resolve<WsRepos>(e.session, 'sandbox-git')
        if (!want?.value.repos?.length || want.since !== e.seq) {
          return // none, or a newer pick already replaced this one
        }
        const imported: string[] = []
        const failed: Array<{ repo: string; error: string }> = []
        for (const r of want.value.repos) {
          try {
            const p = await importRepo(e.session, { ...r, via: `workspace:${want.id}` }, 'user')
            imported.push(p.name)
          } catch (err) {
            failed.push({ repo: `${r.root}:${r.path}`, error: (err as Error).message })
          }
        }
        k.log.append(
          e.session,
          'sandbox-git.workspace',
          { workspace: want.id, imported, failed },
          { actor: 'user' },
        )
      })
    }

    // ---- user routes (token): import, export, apply ----

    // POST {root, path, name?, branch?, depth?} -> the sandbox-git.repo payload
    k.http.route('POST', '/sessions/:id/import', async (req, res, { params, json }) => {
      try {
        sendJson(res, await importRepo(params['id'] ?? '', (await json()) || {}, 'user'))
      } catch (e) {
        sendJson(res, { error: (e as Error).message }, 400)
      }
    })

    // POST {name} -> {seq} of the sandbox-git.export event, or {seq: null} when nothing changed
    k.http.route('POST', '/sessions/:id/export', async (req, res, { params, json }) => {
      try {
        const e = await exportRepo(params['id'] ?? '', (await json())?.name, 'user')
        sendJson(res, { seq: e?.seq ?? null })
      } catch (e) {
        sendJson(res, { error: (e as Error).message }, 400)
      }
    })

    // POST {seq, root?, path?, branch?} -> {root, path, branch, head, created}
    // Target default: where the repo was imported from. A new folder (under a root) becomes a new repo.
    k.http.route('POST', '/sessions/:id/apply', async (req, res, { params, json }) => {
      try {
        const id = params['id'] ?? ''
        const body = (await json()) || {}
        const ev = k.log
          .readAll(id)
          .find((e) => e.seq === body.seq && e.kind === 'sandbox-git.export' && own(e))
        if (!ev) {
          throw new Error(`no sandbox-git.export event #${body.seq} in this session`)
        }
        const p = ev.payload
        const root = body.root ?? p.origin?.root
        const rel = body.path ?? p.origin?.path
        if (root === undefined || rel === undefined) {
          throw new Error(
            'this repo was not imported from your machine: choose a root and a folder',
          )
        }
        const target = await resolveUnder(roots, root, rel, { create: !p.base })
        if (target.exists && !p.base) {
          // a repo made in the sandbox needs an empty target: its history shares nothing with an existing repo
          throw new Error(
            `${root}:${target.path} exists; choose a new folder for a repo made in the sandbox`,
          )
        }
        if (target.exists) {
          await resolveRepo(roots, root, target.path)
        }
        const branch = checkBranch(body.branch || `agent/${id.slice(0, 8)}-${ev.seq}`)
        const r = await applyBundle(target.host, k.log.blobs.get(p.bundle), branch, {
          create: !target.exists,
        })
        const out = {
          seq: ev.seq,
          root,
          path: target.path,
          branch,
          head: r.head,
          created: r.created,
        }
        k.log.append(id, 'sandbox-git.applied', out, { actor: 'user' })
        sendJson(res, out)
      } catch (e) {
        sendJson(res, { error: (e as Error).message }, 400)
      }
    })

    // GET -> {roots: [names], repos: [latest sandbox-git.repo payload per name]}
    k.http.route('GET', '/sessions/:id/repos', async (req, res, { params }) => {
      const repos = new Map<string, RepoPayload>()
      for (const e of k.log.readAll(params['id'] ?? '')) {
        if (e.kind === 'sandbox-git.repo' && own(e)) {
          repos.set(e.payload.name, e.payload)
        }
      }
      sendJson(res, { roots: [...roots.keys()], repos: [...repos.values()] })
    })

    k.context.add({
      id: 'sandbox-git',
      requiresTools: true,
      /** How changes get back to the user, and the repos imported in this session. */
      system: (session: string) => {
        const repos = new Map<string, RepoPayload>()
        for (const e of k.log.readAll(session)) {
          if (e.kind === 'sandbox-git.repo' && own(e)) {
            repos.set(e.payload.name, e.payload)
          }
        }
        const list = [...repos.values()].map(
          (r) =>
            `- ./${r.name}: ${r.path ? `${r.root}:${r.path}` : r.root}, branch ${r.branch}${r.depth ? ` (shallow, ${r.depth})` : ''}`,
        )
        return [
          "Git: you cannot write to the user's machine. To hand over changes in a workspace repo, commit them (or leave them uncommitted) and call repo_export; the user reviews the patch and applies it as a new branch. Keep the imported history (do not rewrite commits that came from the host).",
          ...(list.length ? ["Repos imported from the user's machine:", ...list] : []),
        ].join('\n')
      },
    })

    k.assets('ui')
    k.contribute('ui.renderer', {
      kind: 'sandbox-git.export',
      module: 'export.ts',
      also: ['sandbox-git.applied'],
    })
    k.contribute('ui.renderer', { kind: 'sandbox-git.repo', module: 'repo.ts' })
    k.contribute('ui.renderer', { kind: 'sandbox-git.workspace', module: 'workspace.ts' })
    k.contribute('ui.panel', {
      id: 'sandbox-git',
      title: 'Data & repos',
      order: 60,
      module: 'panel.ts',
      icon: '<svg viewBox="0 0 24 24"><circle cx="6" cy="6" r="2"/><circle cx="6" cy="18" r="2"/><circle cx="18" cy="8" r="2"/><path d="M6 8v8M18 10c0 4-6 3-10 6"/></svg>',
    })
    k.contribute('ui.command', {
      name: 'repos',
      help: 'open the Data & repos panel',
      module: 'command.ts',
    })
  },
}
