/**
 * The environment a plugin process or plugin host starts with: a minimal base (no API keys), the
 * values of the secrets its manifest declares (`capabilities.secrets`), and proxy variables that
 * route its HTTP(S) through the kernel's egress proxy (kernel/netproxy.ts) when it declares
 * `capabilities.net`.
 *
 * Example:
 *   pluginEnv(kernel, { id: 'telegram', capabilities: { secrets: ['TELEGRAM_BOT_TOKEN'] } })
 *   // {PATH, HOME, LANG, TELEGRAM_BOT_TOKEN: '…', HTTPS_PROXY: 'http://telegram:…@127.0.0.1:…'}
 */
import { declared } from './caps.ts'
import { readableSecrets } from './secrets.ts'
import type { SecretKernel, SecretManifest } from './secrets.ts'

/** The kernel parts used. */
export interface EnvKernel extends SecretKernel {
  caps: SecretKernel['caps'] & {
    gate(id: string, m: SecretManifest, cap: string, value?: string): void
  }
  netproxy?: { envFor(id: string, port?: number): Record<string, string> } | null
}

/**
 * Build the environment for one plugin (or the union for several plugins sharing a host). With
 * `shimPort` the plugin is in its own network namespace: it reaches the proxy on that loopback
 * port of its own (kernel/netshim.ts) and `NODE_USE_ENV_PROXY` makes Node's `fetch` honour it.
 */
export function pluginEnv(
  kernel: EnvKernel,
  manifests: SecretManifest | SecretManifest[],
  extra: Record<string, string> = {},
  shimPort?: number,
): Record<string, string | undefined> {
  const list = Array.isArray(manifests) ? manifests : [manifests]
  const out: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    LANG: process.env.LANG || 'C.UTF-8',
    ...extra,
  }
  for (const m of list) {
    // only secrets nobody else declares, or the operator granted (kernel/secrets.ts)
    for (const name of readableSecrets(kernel, m)) {
      if (process.env[name] !== undefined) {
        out[name] = process.env[name]
        kernel.caps.gate(m.id, m, 'secrets', name)
      }
    }
  }
  /** Does the plugin declare any `net` hosts? */
  const declaresNet = (m: SecretManifest) => {
    const d = declared(m, 'net')
    return Array.isArray(d) && d.length > 0
  }
  if (kernel.netproxy && list[0] && list.some(declaresNet)) {
    // a shared host proxies as its group; the proxy admits the union of its members' hosts
    Object.assign(
      out,
      kernel.netproxy.envFor(
        extra['HARNESS_HOST_GROUP'] ? `host:${extra['HARNESS_HOST_GROUP']}` : list[0].id,
        shimPort,
      ),
    )
    if (shimPort) {
      out['NODE_USE_ENV_PROXY'] = '1'
    }
  }
  return out
}
