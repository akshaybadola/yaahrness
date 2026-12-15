/**
 * Plugin sandbox-egress: the network POLICY for sandboxes, provided as service "egress".
 *
 * It owns the allowlist, the approval flow (egress_allow, APPROVE tier) and one allowlist proxy
 * (egress_proxy.py) on the host. It does not touch containers: each sandbox backend asks for
 * `proxy()` and enforces "only the proxy is reachable" in its own way (sandbox-podman: pasta +
 * nftables in the container's network namespace), or reports that it cannot.
 *
 * Example (what a sandbox backend does):
 *   const egress = k.services.get('egress')
 *   const p = await egress.proxy()
 *   // p = { host: 'host.containers.internal', addr: null, port: 3128,
 *   //       env: { HTTP_PROXY: 'http://host.containers.internal:3128', ... } }
 *   egress.add('huggingface.co')   // the proxy reloads its allowlist (SIGHUP)
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type { ChildProcess } from 'node:child_process'
import { num } from '../../kernel/util.ts'
import type { EgressService } from '../../sdk/services.ts'
import type { PluginApi, ToolContext } from '../../sdk/types.ts'
import { ownVersion } from '../../sdk/workspace.ts'
import { createAllowlist, normalizeDomain } from './allowlist.ts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PROXY_SCRIPT = path.join(HERE, 'egress_proxy.py')
const DEFAULT_ALLOW = ['pypi.org', 'files.pythonhosted.org', 'registry.npmjs.org']
const READY_TIMEOUT_MS = 5_000

/** Plugin configuration (plugins.config["sandbox-egress"]; SANDBOX_EGRESS_* override it from the shell). */
export interface EgressConfig {
  allow: string[]
  /** host address the proxy binds */
  listen: string
  port: number
  /** name used in HTTP_PROXY */
  proxyHost: string
  /** proxy IP as seen from the sandbox; '' = the backend resolves proxyHost */
  proxyAddr: string
  python: string
  /** tests only */
  allowPrivate: boolean
}

/**
 * The plugin configuration: defaults, then `env` (SANDBOX_EGRESS_* variables: tests and tools),
 * then `over` (the plugin's config, where the kernel already applied the shell).
 */
export function configFrom(
  env: Record<string, string | undefined>,
  over: Partial<EgressConfig> = {},
): EgressConfig {
  return {
    allow: DEFAULT_ALLOW,
    listen: env.SANDBOX_EGRESS_LISTEN || '127.0.0.1', // host address the proxy binds
    port: num(env.SANDBOX_EGRESS_PORT, 3128),
    proxyHost: env.SANDBOX_EGRESS_PROXY_HOST || 'host.containers.internal', // name used in HTTP_PROXY
    proxyAddr: env.SANDBOX_EGRESS_PROXY_ADDR || '', // proxy IP as seen from the sandbox; '' = backend resolves proxyHost
    python: env.SANDBOX_EGRESS_PYTHON || 'python3',
    allowPrivate: false, // tests only
    ...over,
  }
}

/**
 * The environment a sandbox needs to use the proxy.
 */
export function proxyEnv(
  cfg: Pick<EgressConfig, 'proxyAddr' | 'proxyHost' | 'port'>,
  /** a chat's proxy credential (workspaces): the URL then reads http://s:<token>@host:port */
  token?: string,
): Record<string, string> {
  const url = `http://${token ? `s:${token}@` : ''}${cfg.proxyAddr || cfg.proxyHost}:${cfg.port}`
  const noProxy = 'localhost,127.0.0.1'
  return {
    HTTP_PROXY: url,
    HTTPS_PROXY: url,
    http_proxy: url,
    https_proxy: url,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
  }
}

/** Is a listen address on the host's loopback (127.0.0.0/8, ::1, localhost)? */
export function isLoopbackAddr(addr: string): boolean {
  return /^127\.\d+\.\d+\.\d+$/.test(addr) || addr === '::1' || addr === 'localhost'
}

/**
 * Does a command exist and run? (`<cmd> --version` exits 0)
 */
function runs(cmd: string): boolean {
  const r = spawnSync(cmd, ['--version'], { stdio: 'ignore', timeout: 5000 })
  return r.status === 0
}

export default {
  /**
   * Plugin entry point called by the kernel.
   */
  setup(k: PluginApi<Partial<EgressConfig>>) {
    // the config file with the shell on top (kernel/options.ts): no environment of its own
    const cfg = configFrom({}, k.config)
    k.settings.effective(() => ({ ...cfg }))
    const allowFile = path.join(k.dataDir, 'allow.txt')
    const allowlist = createAllowlist(allowFile, cfg.allow)
    let proxy: { child: ChildProcess; ready: Promise<void> } | null = null

    // ---- workspaces (optional): extra domains per chat, selected by the chat's credential ----
    const workspace = k.services.optional('workspace')
    /** Random per kernel run: a chat's credential is HMAC(secret, session), so none is stored. */
    const secret = crypto.randomBytes(32)
    /** The chat's proxy credential. */
    const tokenOf = (session: string) =>
      crypto.createHmac('sha256', secret).update(session).digest('hex').slice(0, 32)
    const hashOf = (token: string) => crypto.createHash('sha256').update(token).digest('hex')
    const overlayFile = path.join(k.dataDir, 'overlay.json')
    /** Chats that got a credential in this run. */
    const known = new Set<string>()
    let overlayText = ''
    /** Write `{sha256(token): [domains]}` for the chats whose workspace adds domains. The proxy reads it on change. */
    const rebuild = () => {
      if (!workspace) {
        return
      }
      const out: Record<string, string[]> = {}
      for (const session of known) {
        const w = workspace.resolve<{ allow?: string[] }>(session, 'sandbox-egress')
        if (w?.value.allow?.length) {
          out[hashOf(tokenOf(session))] = w.value.allow
        }
      }
      const text = JSON.stringify(out)
      if (text !== overlayText) {
        overlayText = text
        const tmp = `${overlayFile}.${process.pid}.tmp`
        fs.writeFileSync(tmp, text, { mode: 0o600 })
        fs.renameSync(tmp, overlayFile)
      }
    }
    if (workspace) {
      rebuild() // an empty overlay file: the proxy starts with it
      const registered = workspace.register('sandbox-egress', {
        version: ownVersion(import.meta.url),
        label: 'Extra allowed domains',
        /** `{allow: [domain]}` on top of the global allowlist (same rules as egress_allow). */
        normalize(v: unknown) {
          const o = v as { allow?: unknown } | null
          if (!o || typeof o !== 'object' || Array.isArray(o) || !Array.isArray(o.allow)) {
            throw new Error('expected {allow: ["example.com", "*.example.org"]}')
          }
          if (Object.keys(o).some((key) => key !== 'allow')) {
            throw new Error('unknown key (only "allow")')
          }
          if (o.allow.length > 200) {
            throw new Error('at most 200 domains')
          }
          return { allow: [...new Set(o.allow.map((d) => normalizeDomain(d)))] }
        },
      })
      if (!registered.ok) {
        k.logger.warn(`workspaces do not manage this plugin: ${registered.reason}`)
      }
      workspace.onChange(rebuild)
      // a chat picked another workspace: its domains change for connections from now on
      k.events.on('workspace.select', () => rebuild())
      k.lifecycle.on('session.deleted', (id: string) => {
        known.delete(id)
        rebuild()
      })
    }

    /** Ask the running proxy to re-read the allowlist file. */
    function reload() {
      if (proxy && proxy.child.exitCode === null) {
        proxy.child.kill('SIGHUP')
      }
    }

    /**
     * Start the host proxy once (again if it died) and wait until it listens.
     */
    function ensureProxy() {
      if (proxy && proxy.child.exitCode === null && proxy.child.signalCode === null) {
        return proxy.ready
      }
      const args = [
        PROXY_SCRIPT,
        '--listen',
        cfg.listen,
        '--port',
        String(cfg.port),
        '--whitelist',
        allowFile,
        ...(workspace ? ['--overlay', overlayFile] : []),
        ...(cfg.allowPrivate ? ['--allow-private'] : []),
      ]
      const child = spawn(cfg.python, args, { stdio: ['ignore', 'ignore', 'pipe'] })
      let tail = ''
      const ready = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`egress proxy did not start in time: ${tail.trim()}`))
        }, READY_TIMEOUT_MS)
        child.stderr.setEncoding('utf8')
        child.stderr.on('data', (chunk) => {
          tail = (tail + chunk).slice(-2000)
          for (const line of chunk.split('\n').filter(Boolean)) {
            k.logger(line)
          }
          if (/listening on/.test(tail)) {
            clearTimeout(timer)
            resolve()
          }
        })
        child.on('error', (error) => {
          clearTimeout(timer)
          reject(new Error(`cannot run ${cfg.python}: ${error.message}`))
        })
        child.on('exit', (code) => {
          clearTimeout(timer)
          reject(new Error(`egress proxy exited (${code}): ${tail.trim().split('\n').pop()}`))
        })
      })
      ready.catch(() => {})
      proxy = { child, ready }
      return ready
    }

    fs.watchFile(allowFile, { interval: 2000 }, reload) // hand edits take effect too
    k.onStop(() => {
      fs.unwatchFile(allowFile, reload)
      proxy?.child.kill('SIGTERM')
    })

    k.services.provide('egress', {
      list: allowlist.list,
      /** Add a domain and make the proxy pick it up immediately. */
      add(domain: string) {
        const added = allowlist.add(domain)
        reload()
        return added
      },
      isAllowed: allowlist.isAllowed,

      /** Health: python3 must be runnable (it runs the proxy). */
      async health() {
        const ok = runs(cfg.python)
        return {
          ok,
          problems: ok ? [] : [`'${cfg.python}' is not available (it runs the egress proxy).`],
        }
      },

      /**
       * Start the proxy if needed and describe it for a sandbox backend.
       */
      async proxy(session?: string) {
        // with workspaces, every chat's container gets its own credential (a later workspace pick
        // then needs no restart); without the workspace plugin nothing changes
        let token: string | undefined
        if (workspace && session) {
          known.add(session)
          rebuild()
          token = tokenOf(session)
        }
        await ensureProxy()
        return {
          host: cfg.proxyHost,
          addr: cfg.proxyAddr || null,
          port: cfg.port,
          env: proxyEnv(cfg, token),
          loopback: isLoopbackAddr(cfg.listen),
          pinned: Boolean(cfg.proxyAddr),
        }
      },
    })

    k.tools.register({
      name: 'egress_allow',
      tier: 'APPROVE',
      description:
        'Ask the user to allow the sandbox to reach an additional internet domain ' +
        '(e.g. "huggingface.co" or "*.githubusercontent.com"). The user must approve. ' +
        'Allowed domains stay allowed. In a chat that uses a workspace the domain is added to that ' +
        'workspace (every chat using it); otherwise it is allowed for all chats.',
      parameters: {
        type: 'object',
        required: ['domain', 'reason'],
        properties: {
          domain: {
            type: 'string',
            description: 'Host name, optionally *.wildcard for subdomains',
          },
          reason: { type: 'string', description: 'Why it is needed' },
        },
      },
      /** Add the domain after the human approved this call. */
      run: async ({ domain }: { domain?: unknown }, ctx: ToolContext) => {
        // a chat with a workspace: the domain is saved in that workspace (its other chats get it,
        // chats without it do not); no workspace: the global list, as before
        const scoped = workspace ? normalizeDomain(domain) : null
        const w =
          workspace && scoped
            ? workspace.amend<{ allow?: string[] }>(ctx.session, (cur) => ({
                allow: [...(cur?.allow ?? []), scoped],
              }))
            : null
        if (w && scoped) {
          return {
            content: `Allowed ${scoped} for workspace "${w.id}" (every chat that uses it). It is reachable from the sandbox now (use proxy-aware tools: pip, npm, curl, git).`,
            data: { domain: scoped, workspace: w.id, allowlist: allowlist.list() },
          }
        }
        const added = allowlist.add(domain)
        reload()
        return {
          content: `Allowed ${added}. It is reachable from the sandbox now (use proxy-aware tools: pip, npm, curl, git).`,
          data: { domain: added, allowlist: allowlist.list() },
        }
      },
    })

    k.tools.register({
      name: 'egress_list',
      tier: 'READ',
      description: 'List the internet domains the sandbox may reach.',
      parameters: { type: 'object', properties: {} },
      /** Return the allowlist, one host per line. */
      run: async (_args: unknown, ctx: ToolContext) => {
        const w = workspace?.resolve<{ allow?: string[] }>(ctx.session, 'sandbox-egress')
        const lines = [
          ...allowlist.list(),
          ...(w?.value.allow ?? []).map((d) => `${d} (workspace ${w!.id})`),
        ]
        return { content: lines.join('\n') || '(none)' }
      },
    })

    // older sessions contain x.egress events from the previous per-session proxy
    k.contribute('ui.renderer', { kind: 'x.egress', module: 'egress-event.ts' })
    k.assets('ui')
  },
}
