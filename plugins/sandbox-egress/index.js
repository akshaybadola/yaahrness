/**
 * Plugin sandbox-egress: controlled internet access for the sandbox, provided as service "egress".
 *
 * The sandbox container has NO network (--network=none). For each session this plugin runs an
 * allowlist proxy inside the kernel process, listening on a unix socket in a per-session directory.
 * That directory is bind-mounted into the container and a small forwarder there (forwarder/forward.py)
 * exposes it as 127.0.0.1:3128, so HTTP_PROXY works. The socket identifies the session; there are no
 * credentials, no second container, no Podman network.
 *
 *   sandbox container (--network=none)
 *     pip/curl/npm -> 127.0.0.1:3128 -> forward.py -> /run/egress/egress.sock
 *                                                      | (bind mount)
 *   kernel process: createEgressProxy(session) on <runDir>/<session>/egress.sock -> allowlisted hosts
 *
 * The agent can request more domains with the egress_allow tool (APPROVE tier: a human must click).
 *
 * Example (what sandbox-podman does):
 *   const egress = k.services.get('egress')
 *   const net = await egress.network('s1')
 *   // net = { network: 'none', args: ['--volume=...'], env: { HTTP_PROXY: ... },
 *   //         start: [['python3', '/opt/egress-forwarder/forward.py', ...]], ready: [...] }
 *   egress.add('huggingface.co')   // takes effect immediately for every session
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { num } from '../../kernel/util.js'
import { createAllowlist } from './allowlist.js'
import { createEgressProxy } from './proxy.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_ALLOW = ['pypi.org', 'files.pythonhosted.org', 'registry.npmjs.org']
const SOCKET_NAME = 'egress.sock'
const MAX_SOCKET_PATH = 100 // sun_path is 108 bytes on Linux
const DEDUPE_ALLOW_MS = 60_000
const DEDUPE_DENY_MS = 10_000

/**
 * Read the plugin configuration (environment, overridden by plugins.config["sandbox-egress"]).
 *
 * @param {object} env  process.env
 * @param {object} over  per-plugin config from harness.config.json
 * @returns {{allow: string[], port: number, runDir: string, mountOpts: string}}
 */
export function configFrom(env, over = {}) {
  const uid = process.getuid ? process.getuid() : 0
  return {
    allow: DEFAULT_ALLOW,
    port: num(env.SANDBOX_EGRESS_PORT, 3128), // port the forwarder listens on inside the sandbox
    runDir: env.SANDBOX_EGRESS_RUN_DIR || path.join(os.tmpdir(), `chatsbx-${uid}`),
    mountOpts: env.SANDBOX_EGRESS_MOUNT_OPTS || 'ro', // on SELinux hosts use "ro,z"
    allowPrivate: false, // tests only
    ...over,
  }
}

/**
 * Build the pieces a sandbox container needs to use the proxy (see the "egress" service contract
 * in docs/SANDBOX_CONTRACT.md).
 *
 * @param {object} cfg  from configFrom()
 * @param {string} sessionDir  host directory that holds this session's socket
 * @returns {{network: string, args: string[], env: object, start: string[][], ready: string[]}}
 */
export function containerSetup(cfg, sessionDir) {
  const proxyUrl = `http://127.0.0.1:${cfg.port}`
  const noProxy = 'localhost,127.0.0.1'
  const forwarder = ['python3', '/opt/egress-forwarder/forward.py']
  const listen = ['--listen', `127.0.0.1:${cfg.port}`]
  return {
    network: 'none',
    args: [
      `--volume=${sessionDir}:/run/egress:${cfg.mountOpts}`,
      `--volume=${path.join(HERE, 'forwarder')}:/opt/egress-forwarder:${cfg.mountOpts}`,
    ],
    env: {
      HTTP_PROXY: proxyUrl,
      HTTPS_PROXY: proxyUrl,
      http_proxy: proxyUrl,
      https_proxy: proxyUrl,
      NO_PROXY: noProxy,
      no_proxy: noProxy,
    },
    start: [[...forwarder, ...listen, '--socket', `/run/egress/${SOCKET_NAME}`]],
    ready: [...forwarder, ...listen, '--check'],
  }
}

export default {
  /**
   * Plugin entry point called by the kernel.
   *
   * @param {object} k  the kernel API object (docs/PLUGIN_CONTRACT.md)
   */
  setup(k) {
    const cfg = configFrom(process.env, k.config)
    const allowlist = createAllowlist(path.join(k.dataDir, 'allow.txt'), cfg.allow)
    const proxies = new Map() // session -> {server, dir}
    const recent = new Map() // de-duplication of x.egress events
    fs.mkdirSync(cfg.runDir, { recursive: true, mode: 0o700 })

    /**
     * Write one proxy decision to the session log as an x.egress event, collapsing bursts.
     *
     * @param {{session: string, host: string, port: number, verdict: string, reason?: string, method: string}} d
     */
    function record(d) {
      if (!k.log.open(d.session)) {
        return
      }
      const key = `${d.session}|${d.host}|${d.verdict}`
      const window = d.verdict === 'deny' ? DEDUPE_DENY_MS : DEDUPE_ALLOW_MS
      if (Date.now() - (recent.get(key) || 0) < window) {
        return
      }
      recent.set(key, Date.now())
      const payload = {
        host: d.host,
        port: d.port,
        verdict: d.verdict,
        reason: d.reason,
        method: d.method,
      }
      k.log.append(d.session, 'x.egress', payload, { actor: 'system' })
    }

    /**
     * Start (once) the proxy for a session on its own unix socket and return the socket directory.
     *
     * @param {string} session
     * @returns {Promise<string>}  host directory to bind-mount into the sandbox
     */
    async function ensureProxy(session) {
      const existing = proxies.get(session)
      if (existing) {
        return existing.dir
      }
      const dir = path.join(cfg.runDir, session)
      const socketPath = path.join(dir, SOCKET_NAME)
      if (socketPath.length > MAX_SOCKET_PATH) {
        throw new Error(`socket path too long (${socketPath.length}); set SANDBOX_EGRESS_RUN_DIR`)
      }
      fs.rmSync(dir, { recursive: true, force: true })
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      const server = createEgressProxy({
        session,
        isAllowed: allowlist.isAllowed,
        onDecision: record,
        allowPrivate: cfg.allowPrivate,
      })
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(socketPath, resolve)
      })
      fs.chmodSync(socketPath, 0o600)
      proxies.set(session, { server, dir })
      return dir
    }

    /** Stop a session's proxy and remove its socket directory (session deleted or kernel stopping). */
    function closeProxy(session) {
      const entry = proxies.get(session)
      if (!entry) {
        return
      }
      entry.server.close()
      entry.server.closeAllConnections()
      fs.rmSync(entry.dir, { recursive: true, force: true })
      proxies.delete(session)
    }

    k.lifecycle.on('session.deleted', closeProxy)
    k.onStop(() => {
      for (const session of [...proxies.keys()]) {
        closeProxy(session)
      }
    })

    k.services.provide('egress', {
      list: allowlist.list,
      add: allowlist.add,
      isAllowed: allowlist.isAllowed,

      /** Health of the egress setup: the forwarder script must exist (no Podman involved). */
      async health() {
        const problems = []
        if (!fs.existsSync(path.join(HERE, 'forwarder', 'forward.py'))) {
          problems.push('forwarder/forward.py is missing')
        }
        return { ok: problems.length === 0, problems }
      },

      /** What a sandbox container needs to reach this session's proxy (and nothing else). */
      async network(session) {
        const dir = await ensureProxy(session)
        return containerSetup(cfg, dir)
      },
    })

    k.tools.register({
      name: 'egress_allow',
      tier: 'APPROVE',
      description:
        'Ask the user to allow the sandbox to reach an additional internet domain ' +
        '(e.g. "huggingface.co" or "*.githubusercontent.com"). The user must approve. ' +
        'Allowed domains stay allowed.',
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
      run: async ({ domain }) => {
        const added = allowlist.add(domain)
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
      run: async () => ({ content: allowlist.list().join('\n') || '(none)' }),
    })

    k.contribute('ui.renderer', { kind: 'x.egress', module: 'egress-event.js' })
    k.assets('ui')
  },
}
