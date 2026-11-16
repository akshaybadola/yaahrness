import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import { num } from '../../kernel/util.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const DOMAIN_RE = /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/
const DEFAULT_ALLOW = ['pypi.org', 'files.pythonhosted.org', 'registry.npmjs.org']

export default {
  setup(k) {
    const e = process.env
    const cfg = {
      podman: e.SANDBOX_PODMAN || 'podman',
      image: e.SANDBOX_IMAGE || 'localhost/chat-sandbox:latest',
      internalNet: e.SANDBOX_EGRESS_NETWORK || 'chatsbx-internal',
      externalNet: e.SANDBOX_EGRESS_EXTERNAL_NETWORK || 'podman', // a network WITH outbound access (rootless default is "podman")
      proxyName: 'chatsbx-egress',
      port: num(e.SANDBOX_EGRESS_PORT, 3128),
      allow: DEFAULT_ALLOW,
      ...k.config,
    }
    const dir = k.dataDir
    const allowFile = path.join(dir, 'allow.txt')
    const secretFile = path.join(dir, 'secret')
    if (!fs.existsSync(allowFile)) fs.writeFileSync(allowFile, `# one host per line; "*.example.com" matches subdomains only\n${cfg.allow.join('\n')}\n`, { mode: 0o600 })
    if (!fs.existsSync(secretFile)) fs.writeFileSync(secretFile, crypto.randomBytes(24).toString('hex'), { mode: 0o600 })
    const secret = fs.readFileSync(secretFile, 'utf8').trim()
    const tokenFor = (session) => crypto.createHmac('sha256', secret).update(session).digest('hex').slice(0, 32)

    const podman = (args, timeout = 20_000) =>
      new Promise((resolve) => {
        let out = ''
        const c = spawn(cfg.podman, args, { stdio: ['ignore', 'pipe', 'pipe'] })
        const t = setTimeout(() => c.kill('SIGKILL'), timeout)
        c.stdout.on('data', (d) => (out += d)); c.stderr.on('data', (d) => (out += d))
        c.on('error', (err) => { clearTimeout(t); resolve({ code: -1, out: err.code === 'ENOENT' ? `'${cfg.podman}' was not found on PATH` : err.message }) })
        c.on('close', (code) => { clearTimeout(t); resolve({ code, out: out.trim() }) })
      })

    const list = () => fs.readFileSync(allowFile, 'utf8').split('\n').map((l) => l.replace(/#.*/, '').trim().toLowerCase()).filter(Boolean)
    const normalize = (d) => {
      d = String(d || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/:\d+$/, '')
      if (!DOMAIN_RE.test(d)) throw new Error(`"${d}" is not a valid domain (IP addresses and bare TLDs are not allowed)`)
      if (/^\*\.[a-z]{2,24}$/.test(d)) throw new Error('wildcards on a bare TLD are not allowed')
      return d
    }
    function add(domain) {
      const d = normalize(domain)
      const cur = list()
      if (!cur.includes(d)) {
        const tmp = allowFile + '.tmp'
        fs.writeFileSync(tmp, fs.readFileSync(allowFile, 'utf8').replace(/\n*$/, '\n') + d + '\n', { mode: 0o600 })
        fs.renameSync(tmp, allowFile) // the proxy reloads on mtime change; atomic so it never sees a partial file
      }
      return d
    }

    let ready = null
    async function ensureProxy() {
      if (ready) return ready
      ready = (async () => {
        let r = await podman(['network', 'exists', cfg.internalNet])
        if (r.code !== 0) {
          r = await podman(['network', 'create', '--internal', cfg.internalNet])
          if (r.code !== 0) throw new Error(`cannot create internal network: ${r.out}`)
        }
        r = await podman(['container', 'exists', cfg.proxyName])
        if (r.code !== 0) {
          r = await podman([
            'run', '-d', '--rm', `--name=${cfg.proxyName}`, '--pull=never',
            `--network=${cfg.internalNet},${cfg.externalNet}`,
            '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=256', '--memory=256m',
            `--volume=${HERE}/proxy:/opt/egress:ro,Z`, `--volume=${dir}:/etc/egress:ro,Z`,
            `--env=EGRESS_SECRET=${secret}`, `--env=EGRESS_PORT=${cfg.port}`, '--env=EGRESS_ALLOW_FILE=/etc/egress/allow.txt',
            cfg.image, 'node', '/opt/egress/egress-proxy.mjs',
          ], 60_000)
          if (r.code !== 0) throw new Error(`cannot start the egress proxy: ${r.out.split('\n').pop()}`)
        }
        tail()
      })().catch((err) => { ready = null; throw err })
      return ready
    }

    // proxy decisions -> `x.egress` events on the session that made the request (attribution via proxy auth)
    let tailing = null
    const seen = new Map()
    function tail() {
      if (tailing) return
      tailing = spawn(cfg.podman, ['logs', '-f', '--tail=0', cfg.proxyName], { stdio: ['ignore', 'pipe', 'ignore'] })
      tailing.on('close', () => { tailing = null })
      tailing.on('error', () => { tailing = null })
      readline.createInterface({ input: tailing.stdout }).on('line', (line) => {
        let j; try { j = JSON.parse(line) } catch { return }
        if (!j.session || !j.host || !k.log.open(j.session)) return
        const key = `${j.session}|${j.host}|${j.verdict}`
        if (Date.now() - (seen.get(key) || 0) < (j.verdict === 'deny' ? 10_000 : 60_000)) return // de-duplicate bursts
        seen.set(key, Date.now())
        k.log.append(j.session, 'x.egress', { host: j.host, port: j.port, verdict: j.verdict, reason: j.reason, method: j.method }, { actor: 'system' })
      })
    }
    k.onStop(() => { tailing?.kill() })

    k.services.provide('egress', {
      list,
      add,
      isAllowed: (host) => list().some((p) => (p.startsWith('*.') ? host.endsWith(p.slice(1)) && host.length > p.length - 1 : p === host)),
      async health() {
        const v = await podman(['--version'])
        if (v.code !== 0) return { ok: false, problems: [v.out] }
        const im = await podman(['image', 'exists', cfg.image])
        return im.code === 0 ? { ok: true, problems: [] } : { ok: false, problems: [`image ${cfg.image} is missing (npm run sandbox:build)`] }
      },
      // what a sandbox container needs to reach the proxy (and nothing else)
      async network(session) {
        await ensureProxy()
        const url = `http://${encodeURIComponent(session)}:${tokenFor(session)}@${cfg.proxyName}:${cfg.port}`
        const noProxy = 'localhost,127.0.0.1'
        return { network: cfg.internalNet, env: { HTTP_PROXY: url, HTTPS_PROXY: url, http_proxy: url, https_proxy: url, NO_PROXY: noProxy, no_proxy: noProxy } }
      },
      tokenFor, // exposed for tests / other proxies
    })

    k.tools.register({
      name: 'egress_allow',
      tier: 'APPROVE',
      description: 'Ask the user to allow the sandbox to reach an additional internet domain (e.g. "huggingface.co" or "*.githubusercontent.com"). The user must approve. Allowed domains stay allowed.',
      parameters: { type: 'object', required: ['domain', 'reason'], properties: { domain: { type: 'string', description: 'Host name, optionally *.wildcard for subdomains' }, reason: { type: 'string', description: 'Why it is needed' } } },
      run: async ({ domain }) => {
        const d = add(domain)
        return { content: `Allowed ${d}. It is reachable from the sandbox now (use the proxy-aware tools: pip, npm, curl, git).`, data: { domain: d, allowlist: list() } }
      },
    })
    k.tools.register({
      name: 'egress_list',
      tier: 'READ',
      description: 'List the internet domains the sandbox may reach.',
      parameters: { type: 'object', properties: {} },
      run: async () => ({ content: list().join('\n') || '(none)' }),
    })
    k.contribute('ui.renderer', { kind: 'x.egress', module: 'egress-event.js' })
    k.assets('ui')
  },
}
