/**
 * The environment a plugin process or plugin host starts with: a minimal base (no API keys), the
 * values of the secrets its manifest declares (`capabilities.secrets`), and proxy variables that
 * route its HTTP(S) through the kernel's egress proxy (kernel/netproxy.js) when it declares
 * `capabilities.net`.
 *
 * Example:
 *   pluginEnv(kernel, { id: 'telegram', capabilities: { secrets: ['TELEGRAM_BOT_TOKEN'] } })
 *   // {PATH, HOME, LANG, TELEGRAM_BOT_TOKEN: '…', HTTPS_PROXY: 'http://telegram:…@127.0.0.1:…'}
 */
import { declared } from './caps.ts'
import { readableSecrets } from './secrets.ts'

/**
 * Build the environment for one plugin (or the union for several plugins sharing a host).
 *
 * @param {object} kernel
 * @param {object|object[]} manifests
 * @param {object} [extra]  additional variables (`HARNESS_HOST_GROUP` marks a shared host)
 * @returns {object}
 */
export function pluginEnv(kernel, manifests, extra = {}) {
  const list = Array.isArray(manifests) ? manifests : [manifests]
  const out = {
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
  if (kernel.netproxy && list.some((m) => (declared(m, 'net') || []).length)) {
    // a shared host proxies as its group; the proxy admits the union of its members' hosts
    Object.assign(
      out,
      kernel.netproxy.envFor(
        extra.HARNESS_HOST_GROUP ? `host:${extra.HARNESS_HOST_GROUP}` : list[0].id,
      ),
    )
  }
  return out
}
