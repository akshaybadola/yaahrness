/**
 * What GET /config sends the configuration editor (kernel/routes.ts configView) and the answers of
 * the plan and save routes. Type-only; values the editor does not read are left out.
 *
 * Example:
 *   const data: ConfigView = await api.getConfig()
 *   data.plugins.filter((p) => p.status === 'failed')
 */
import type { Field } from '../../../../../sdk/settings.ts'

export type { Field }

/**
 * A variable the Config tab shows by name (`key`): a plugin's process variable (`settings.env`,
 * held at `env.<key>`) or a shell-only kernel variable (`path` null).
 */
export interface EnvField extends Field {
  plugin: string
  section?: string
  path?: string | null
  /** only the shell sets it (HARNESS_HOME, HARNESS_PLUGINS…) */
  shellOnly?: boolean
}

/** A folder a plugin asks for, and what became of the request. */
export interface MountView {
  path: string
  mode: 'ro' | 'rw'
  source: string
  approved: boolean
  /** why it is never mounted (a system folder, the harness data...) */
  refused?: string
  /** the user said no */
  denied?: boolean
}

/** What a confined plugin's sandbox holds (where.confinement). */
export interface Confinement {
  mode: string
  why?: string
  net?: boolean
  mounts?: { path: string; mode: 'ro' | 'rw'; source?: string }[]
  ro?: string[]
  rw?: string[]
  pending?: { path: string }[]
  interpreter?: {
    python?: string
    version?: string
    editable?: Record<string, unknown>
    error?: string
    refused?: { path: string; why: string }[]
  }
}

/** Where a plugin runs and why. */
export interface Where {
  /** inproc | host:<group> | process; null for a broken manifest */
  mode: string | null
  reason: string
  confinement: Confinement | null
}

/** A service a plugin needs (`range`) or provides (`version`). */
export interface ServiceRef {
  name: string
  range?: string
  version?: string
}

/** One plugin card. */
export interface PluginView {
  id: string
  version: string
  description?: string
  status: string
  error: string | null
  enabled: boolean
  requires?: ServiceRef[]
  optional?: ServiceRef[]
  provides?: ServiceRef[]
  problems: string[]
  fields: Field[]
  mounts: MountView[]
  where?: Where
  schemaErrors: string[]
  /** what the config file holds for it (secrets masked) */
  config: Record<string, unknown>
  /** keys of its config the shell overrides -> the variable */
  shell?: Record<string, string>
  /** the same with the shell's value (secrets masked); `error`: the value is ignored */
  shellValues?: Record<string, ShellView>
  /** the Config tab section that shows all its options (null: this card shows them) */
  section?: string | null
  /** order among the plugins of one section (lower first) */
  sectionOrder?: number
  /** the values in effect, if the plugin reports them */
  effective: Record<string, unknown> | null
}

/** A shell override of a field: the variable, its value (masked secrets), why it is ignored. */
export interface ShellView {
  name: string
  value: string
  error?: string
}

/** The kernel's options with a place in the file, keyed by their path (PUT /config/kernel). */
export interface KernelView {
  fields: Field[]
  config: Record<string, unknown>
  shell: Record<string, string>
  shellValues: Record<string, ShellView>
}

/** An option's value and where it comes from (secrets are masked): shell > file > default. */
export interface EnvState {
  value: string
  source: 'file' | 'shell' | 'default' | 'unset'
  /** set in the shell (it wins over the file) */
  shell?: boolean
  set?: boolean
}

/** Where the config file is, and who decided it. */
export interface Location {
  path?: string
  source?: string
  default?: string
  variable?: string
}

/** The GET /config payload. */
export interface ConfigView {
  /** managed mode (a user's kernel behind the gateway): settings read-only, writes refused */
  managed?: boolean
  writable: boolean
  restartable: boolean
  restartNeeded: boolean
  sandboxRestartable: boolean
  configPath: string
  locations?: Partial<Record<'config', Location>>
  /** files an older harness read that are ignored now (npm run config:migrate) */
  legacy?: { file: string; message: string }[]
  pluginsFromEnv: string | null
  runtimeConfig?: {
    trusted: { path: string; given: string }[]
    trustedIsDefault: boolean
    runtime: Record<string, string>
    confine: { mode?: string }
  }
  kernel: KernelView
  plugins: PluginView[]
  /** process variables (`env:`) and the shell-only kernel variables */
  envFields: EnvField[]
  env: Record<string, EnvState>
}

/** GET /config/plan: what else changes when a plugin is switched. */
export interface EnablePlan {
  enable: string[]
  disable: string[]
  problems: string[]
  confirm?: string | null
}

/** PUT /config/plugins/:id */
export interface SaveResult {
  restartNeeded?: boolean
  sandboxRestart?: boolean
  /** saved keys the shell overrides ("memory (SANDBOX_MEMORY)") */
  shadowed?: string[]
}

/** GET /agent-loop/plugins: plugins a chat can switch and the defaults for new chats. */
export interface DefaultSessionPlugins {
  plugins: { id: string; tools: string[]; context: string[] }[]
  /** null: all */
  sessionPlugins: string[] | null
}
