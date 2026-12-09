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

/** An environment variable a plugin (or the kernel) declares. */
export interface EnvField extends Field {
  plugin: string
  section?: string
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
  /** what harness.config.json holds for it */
  config: Record<string, unknown>
  /** the values in effect, if the plugin reports them */
  effective: Record<string, unknown> | null
}

/** A variable's value and where it comes from (secrets are masked). */
export interface EnvState {
  value: string
  source: 'file' | 'shell' | 'default' | 'unset'
  /** also set in the shell (the file wins) */
  shell?: boolean
  set?: boolean
}

/** Where the config or env file is, and who decided it. */
export interface Location {
  path?: string
  source?: string
  default?: string
  variable?: string
}

/** The GET /config payload. */
export interface ConfigView {
  writable: boolean
  restartable: boolean
  restartNeeded: boolean
  sandboxRestartable: boolean
  configPath: string
  envPath: string
  locations?: Partial<Record<'config' | 'env', Location>>
  pluginsFromEnv: string | null
  runtimeConfig?: {
    trusted: { path: string; given: string }[]
    trustedIsDefault: boolean
    runtime: Record<string, string>
    confine: { mode?: string }
  }
  plugins: PluginView[]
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
}

/** GET /agent-loop/plugins: plugins a chat can switch and the defaults for new chats. */
export interface DefaultSessionPlugins {
  plugins: { id: string; tools: string[]; context: string[] }[]
  /** null: all */
  sessionPlugins: string[] | null
}
