/**
 * Who may read a secret (an environment variable a plugin declares in `capabilities.secrets` or
 * `settings.env`).
 *
 * An in-process plugin shares the kernel's memory: it can read anything, so it is not checked
 * here. A plugin outside the kernel (plugin host, process plugin) gets a variable it declares
 * only when nobody else declares it too, or when the operator granted it:
 *
 *   "plugins": { "grants": { "trainer": { "secrets": ["HF_TOKEN"] } } }
 *
 * "Somebody else" is the kernel (KERNEL_ENV) or any other plugin found in the plugin dirs,
 * enabled or not. Without this a plugin could list ANTHROPIC_API_KEY in its own plugin.json and
 * read the LLM key. A refused secret is left out (k.env returns "", a process plugin's
 * environment lacks it) and logged once per plugin and name with a loud warning.
 *
 * Example:
 *   secretRefusal(kernel, manifest, 'ANTHROPIC_API_KEY')
 *   // 'ANTHROPIC_API_KEY is also declared by llm: plugins.grants.notes.secrets must list it'
 */
import { declared } from './caps.ts'
import type { CapManifest } from './caps.ts'
import { KERNEL_ENV } from './settings.ts'
import { ownVariables } from './options.ts'

/** A manifest as these checks read it. */
export interface SecretManifest extends CapManifest {
  id: string
  mode?: string | undefined
  runtime?: string | undefined
}

/** The kernel parts used. */
export interface SecretKernel {
  /** every manifest found in the plugin dirs (kernel/plugins.ts sets it before loading) */
  manifests?: SecretManifest[]
  log: { warn(msg: string): void }
  caps: {
    note(r: unknown, cap: string, value: unknown, outcome: 'denied'): void
    rec(id: string): unknown
  }
  secretWarned?: Set<string>
}

/** Does a plugin run outside the kernel process? */
const outside = (m: SecretManifest): boolean =>
  m.runtime === 'process' || m.mode === 'process' || String(m.mode || '').startsWith('host:')

/** Names a manifest declares itself (operator grants merged into `capabilities` do not count). */
function ownDeclarations(m: SecretManifest): string[] {
  const granted = new Set(grantedSecrets(m))
  const caps = Array.isArray(m.capabilities?.['secrets'])
    ? (m.capabilities['secrets'] as unknown[])
    : []
  const env = ownVariables(m)
  return [...caps.map(String).filter((n) => !granted.has(n)), ...env]
}

/** Secrets the operator granted this plugin (`plugins.grants.<id>.secrets`). */
const grantedSecrets = (m: SecretManifest): string[] => {
  const g = m.grants?.['secrets']
  return Array.isArray(g) ? g.map(String) : []
}

/** Who else declares `name`: "kernel" and/or other plugin ids. */
export function otherDeclarers(kernel: SecretKernel, m: SecretManifest, name: string): string[] {
  const out: string[] = []
  if (KERNEL_ENV.some((f) => f.key === name)) {
    out.push('kernel')
  }
  for (const other of kernel.manifests || []) {
    if (other.id !== m.id && ownDeclarations(other).includes(name)) {
      out.push(other.id)
    }
  }
  return out
}

/** Why `m` may not read `name`, or null when it may. */
export function secretRefusal(
  kernel: SecretKernel,
  m: SecretManifest,
  name: string,
): string | null {
  if (!outside(m) || grantedSecrets(m).includes(name)) {
    return null
  }
  const others = otherDeclarers(kernel, m, name)
  if (!others.length) {
    return null
  }
  return `${name} is also declared by ${others.join(', ')}: plugins.grants.${m.id}.secrets must list it`
}

/**
 * The declared secrets `m` may read (no globs), warning loudly, once per plugin and name, about
 * each one held back.
 */
export function readableSecrets(kernel: SecretKernel, m: SecretManifest): string[] {
  const d = declared(m, 'secrets')
  const names = (Array.isArray(d) ? d : []).filter((n) => !n.includes('*'))
  const ok: string[] = []
  for (const name of names) {
    const why = secretRefusal(kernel, m, name)
    if (!why) {
      ok.push(name)
      continue
    }
    kernel.caps.note(kernel.caps.rec(m.id), 'secrets', name, 'denied')
    kernel.secretWarned ||= new Set()
    const key = `${m.id}\0${name}`
    if (!kernel.secretWarned.has(key)) {
      kernel.secretWarned.add(key)
      kernel.log.warn(
        [
          '',
          '!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!',
          `!! SECRET WITHHELD: plugin "${m.id}" (runs outside the kernel) asks for ${name}`,
          `!! ${why}`,
          `!! If ${m.id} should have it, add to the kernel config and restart:`,
          `!!   "plugins": { "grants": { "${m.id}": { "secrets": ["${name}"] } } }`,
          `!! If you did not expect ${m.id} to want ${name}, do not grant it: ask why first.`,
          '!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!',
        ].join('\n'),
      )
    }
  }
  return ok
}
