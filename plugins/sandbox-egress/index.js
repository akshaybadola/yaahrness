/**
 * Plugin sandbox-egress: controlled internet access for the sandbox, provided as service "egress".
 *
 * One allowlist proxy (egress_proxy.py) runs on the host as a child of the kernel. Sandbox
 * containers start with a normal rootless network (pasta), and before any command runs in them
 * the engine calls `attach()`, which writes nftables rules into the container's network
 * namespace (firewall.js): loopback and the proxy's address:port are allowed, everything else
 * is dropped. If the rules cannot be applied the container is killed.
 *
 *   sandbox container (--network=pasta, nft: only proxy:3128)
 *     pip/curl/npm -> HTTP(S)_PROXY=http://host.containers.internal:3128
 *                       | pasta maps host.containers.internal to the host's loopback
 *   host: egress_proxy.py on 127.0.0.1:3128 -> allowlisted hosts (80/443, public IPs only)
 *
 * The agent can request more domains with the egress_allow tool (APPROVE tier: a human must click).
 *
 * Example (what sandbox-podman does):
 *   const egress = k.services.get('egress')
 *   const net = await egress.network('s1')
 *   // net = { network: 'pasta', args: [], env: { HTTP_PROXY: ... }, start: [], ready: null, attach }
 *   // podman run ... ; then: await net.attach({ name, pid, exec })
 *   egress.add('huggingface.co')   // the proxy reloads its allowlist (SIGHUP)
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { num } from '../../kernel/util.js'
import { createAllowlist } from './allowlist.js'
import { applyFirewall, proxyAddrFromHosts } from './firewall.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PROXY_SCRIPT = path.join(HERE, 'egress_proxy.py')
const DEFAULT_ALLOW = ['pypi.org', 'files.pythonhosted.org', 'registry.npmjs.org']
const READY_TIMEOUT_MS = 5_000

/**
 * Read the plugin configuration (environment, overridden by plugins.config["sandbox-egress"]).
 *
 * @param {object} env  process.env
 * @param {object} over  per-plugin config from harness.config.json
 * @returns {object} config
 */
export function configFrom(env, over = {}) {
  return {
    allow: DEFAULT_ALLOW,
    listen: env.SANDBOX_EGRESS_LISTEN || '127.0.0.1', // host address the proxy binds
    port: num(env.SANDBOX_EGRESS_PORT, 3128),
    podmanNetwork: env.SANDBOX_EGRESS_NETWORK || 'pasta', // podman --network for egress containers
    proxyHost: env.SANDBOX_EGRESS_PROXY_HOST || 'host.containers.internal', // name used in HTTP_PROXY
    proxyAddr: env.SANDBOX_EGRESS_PROXY_ADDR || '', // IP for the nft rule; '' = read from the container's /etc/hosts
    python: env.SANDBOX_EGRESS_PYTHON || 'python3',
    nsenter: env.SANDBOX_EGRESS_NSENTER || 'nsenter',
    nft: env.SANDBOX_EGRESS_NFT || (fs.existsSync('/usr/sbin/nft') ? '/usr/sbin/nft' : 'nft'),
    allowPrivate: false, // tests only
    ...over,
  }
}

/**
 * The environment a sandbox needs to use the proxy.
 *
 * @param {object} cfg  from configFrom()
 * @returns {object} HTTP(S)_PROXY / NO_PROXY in both cases
 */
export function proxyEnv(cfg) {
  const url = `http://${cfg.proxyAddr || cfg.proxyHost}:${cfg.port}`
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

/**
 * Does a command exist and run? (`<cmd> --version` exits 0)
 *
 * @param {string} cmd
 * @returns {boolean}
 */
function runs(cmd) {
  const r = spawnSync(cmd, ['--version'], { stdio: 'ignore', timeout: 5000 })
  return r.status === 0
}

export default {
  /**
   * Plugin entry point called by the kernel.
   *
   * @param {object} k  the kernel API object (docs/PLUGIN_CONTRACT.md)
   */
  setup(k) {
    const cfg = configFrom(process.env, k.config)
    const allowFile = path.join(k.dataDir, 'allow.txt')
    const allowlist = createAllowlist(allowFile, cfg.allow)
    let proxy = null // { child, ready: Promise }

    /** Ask the running proxy to re-read the allowlist file. */
    function reload() {
      if (proxy && proxy.child.exitCode === null) {
        proxy.child.kill('SIGHUP')
      }
    }

    /**
     * Start the host proxy once (again if it died) and wait until it listens.
     *
     * @returns {Promise<void>}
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
        ...(cfg.allowPrivate ? ['--allow-private'] : []),
      ]
      const child = spawn(cfg.python, args, { stdio: ['ignore', 'ignore', 'pipe'] })
      let tail = ''
      const ready = new Promise((resolve, reject) => {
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

    /**
     * Lock a freshly started container down to the proxy (called by the engine before any exec).
     *
     * @param {{pid: number|string, exec: (argv: string[]) => Promise<{code: number, out: string}>}} c
     */
    async function attach({ pid, exec }) {
      let addr = cfg.proxyAddr
      if (!addr) {
        const hosts = await exec(['cat', '/etc/hosts'])
        addr = hosts.code === 0 ? proxyAddrFromHosts(hosts.out, cfg.proxyHost) : null
        if (!addr) {
          throw new Error(
            `${cfg.proxyHost} is not in the container's /etc/hosts; set SANDBOX_EGRESS_PROXY_ADDR`,
          )
        }
      }
      await applyFirewall({ pid, addr, port: cfg.port, nsenter: cfg.nsenter, nft: cfg.nft })
    }

    k.services.provide('egress', {
      list: allowlist.list,
      /** Add a domain and make the proxy pick it up immediately. */
      add(domain) {
        const added = allowlist.add(domain)
        reload()
        return added
      },
      isAllowed: allowlist.isAllowed,

      /** Health: python3 (for the proxy), nsenter and nft (for the firewall) must be runnable. */
      async health() {
        const problems = []
        for (const [cmd, why] of [
          [cfg.python, 'runs the egress proxy'],
          [cfg.nsenter, 'enters the container namespaces'],
          [cfg.nft, 'writes the sandbox firewall'],
        ]) {
          if (!runs(cmd)) {
            problems.push(`'${cmd}' is not available (it ${why}).`)
          }
        }
        return { ok: problems.length === 0, problems }
      },

      /** What a sandbox container needs: a network mode, proxy env and the lockdown hook. */
      async network() {
        await ensureProxy()
        return {
          network: cfg.podmanNetwork,
          args: [],
          env: proxyEnv(cfg),
          start: [],
          ready: null,
          attach,
        }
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
      run: async () => ({ content: allowlist.list().join('\n') || '(none)' }),
    })

    // older sessions contain x.egress events from the previous per-session proxy
    k.contribute('ui.renderer', { kind: 'x.egress', module: 'egress-event.js' })
    k.assets('ui')
  },
}
