/**
 * Managed mode (docs/MANAGED_MODE.md): a kernel that runs for one user behind the login gateway,
 * from a config file the gateway generates. The user drives their own chats, tools and sandboxes
 * but cannot change the configuration, read the kernel's logs, approve folders or revoke plugin
 * grants, and the kernel refuses to start with options that would raise a plugin's privileges.
 *
 * Example:
 *   isManaged({ managed: true })                  // true (only the config file sets it)
 *   managedRefusal('PUT', '/config/kernel')       // 'settings are managed by the operator …'
 *   managedProblems(kernel)                       // [] or why this config must not run managed
 *   await busyReport(kernel)                      // {busy: true, why: ['tool bash in "Fit"']}
 */
import fs from 'node:fs'
import path from 'node:path'
import type { Kernel, KernelConfig } from './index.ts'

/** Does the config ask for managed mode? (hand-edit option `managed`; no shell variable) */
export function isManaged(config: KernelConfig | null | undefined): boolean {
  return config?.['managed'] === true
}

/**
 * Why a core route is off in managed mode, or null when it stays on. `pattern` is the route as
 * registered ('/config/mounts/:id'). Off: every write under /config (settings, plugins on/off,
 * folder approvals, locations, restarts), the kernel logs, and revoking a plugin's session grant.
 */
export function managedRefusal(method: string, pattern: string): string | null {
  const m = method.toUpperCase()
  if (m !== 'GET' && (pattern === '/config' || pattern.startsWith('/config/'))) {
    return 'settings are managed by the operator (managed mode): they are read-only here'
  }
  if (pattern === '/logs' || pattern.startsWith('/logs/')) {
    return 'the kernel logs are the operator’s (managed mode)'
  }
  if (m === 'DELETE' && pattern === '/plugins/:id/session-grants/:session') {
    return 'plugin grants are managed by the operator (managed mode)'
  }
  return null
}

/** Is `id` a plugin of the harness's own plugins/ folder? */
const harnessPlugin = (root: string, id: string) =>
  /^[a-z0-9][a-z0-9-]*$/.test(id) && fs.existsSync(path.join(root, 'plugins', id, 'plugin.json'))

/**
 * Options a managed kernel refuses to start with: anything that runs a plugin from outside the
 * harness's own folder in-process, grants a plugin more than its manifest, or weakens capability
 * checks and confinement. Extra plugin folders are allowed; their plugins run out of process.
 */
export function managedProblems(kernel: Pick<Kernel, 'config' | 'root' | 'home'>): string[] {
  const cfg = kernel.config || {}
  const plugins = cfg['plugins'] || {}
  const caps = cfg['capabilities'] || {}
  const out: string[] = []
  const grants = plugins.grants
  if (grants && typeof grants === 'object' && Object.keys(grants).length) {
    out.push('plugins.grants (operator grants) are refused')
  }
  const own = path.join(kernel.root, 'plugins')
  const trusted: unknown = plugins.trusted
  if (trusted !== undefined) {
    const list = Array.isArray(trusted) ? trusted : [trusted]
    const extra = list.filter((d) => path.resolve(kernel.root, String(d)) !== own)
    if (extra.length) {
      out.push(
        `plugins.trusted may only name the harness's own plugins folder (not ${extra.join(', ')})`,
      )
    }
  }
  for (const [id, where] of Object.entries(plugins.runtime || {})) {
    if (where === 'inproc' && !harnessPlugin(kernel.root, id)) {
      out.push(
        `plugins.runtime.${id}: "inproc" is refused for a plugin outside the harness's own folder`,
      )
    }
  }
  if (caps.mode !== undefined && caps.mode !== 'enforce') {
    out.push(`capabilities.mode "${caps.mode}" is refused (enforce only)`)
  }
  if (caps.undeclared !== undefined && caps.undeclared !== 'deny') {
    out.push(`capabilities.undeclared "${caps.undeclared}" is refused (deny only)`)
  }
  if (caps.netAllowPrivate === true) {
    out.push('capabilities.netAllowPrivate is refused')
  }
  if (plugins.hostPermissions === false) {
    out.push('plugins.hostPermissions: false is refused')
  }
  if (plugins.confine?.mode === 'none') {
    out.push('plugins.confine.mode "none" is refused')
  }
  const sandbox = plugins.config?.['sandbox-podman']
  if (sandbox?.workspace === 'bind') {
    // bind workspaces are host folders: only inside this user's own data folder
    const base = sandbox.baseDir ? path.resolve(kernel.home, String(sandbox.baseDir)) : ''
    if (!base || !(base === kernel.home || base.startsWith(kernel.home + path.sep))) {
      out.push(
        `plugins.config.sandbox-podman: workspace "bind" needs baseDir inside the user's data folder (${kernel.home})`,
      )
    }
  }
  return out
}

/** How long a service may take to say whether it is busy before it counts as busy. */
const BUSY_TIMEOUT_MS = 2000

/**
 * What would be cut off if the gateway stopped this kernel now: tool calls in flight (commands,
 * notebook cells, …) and what services report through their optional `busy()` (agent turns,
 * scheduled jobs running, open terminals). A service that fails or does not answer in time counts
 * as busy: the gateway keeps a kernel it cannot vouch for.
 */
export async function busyReport(kernel: Kernel): Promise<{ busy: boolean; why: string[] }> {
  const why: string[] = []
  /** A session's title for the report (its id when it has none). */
  const title = (s: string) => {
    try {
      return `"${kernel.store.open(s)?.title || s}"`
    } catch {
      return s
    }
  }
  for (const r of kernel.tools.running.values()) {
    why.push(`tool ${r.name} in ${title(r.session)}`)
  }
  for (const [name, svc] of kernel.services) {
    const busy = (svc.impl as { busy?: unknown } | null)?.busy
    if (typeof busy !== 'function') {
      continue
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const said = await Promise.race([
        Promise.resolve(busy.call(svc.impl)),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('no answer')), BUSY_TIMEOUT_MS)
        }),
      ])
      for (const line of Array.isArray(said) ? said : []) {
        why.push(`${name}: ${String(line)}`)
      }
    } catch (e) {
      why.push(`${name}: ${(e as Error).message || 'failed'}`)
    } finally {
      clearTimeout(timer)
    }
  }
  return { busy: why.length > 0, why }
}
