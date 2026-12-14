/**
 * Options: every setting has exactly one place in the config file (harness.config.yaml) and may
 * have a shell variable that overrides it. Order: built-in default < config file < shell.
 *
 * Where an option lives:
 * - kernel options (KERNEL_ENV with `path`): at that path, e.g. `server.port` (shell `PORT`);
 *   kernel options with no shell variable are KERNEL_FILE_OPTIONS (kernel/settings.ts);
 * - a plugin's `settings.fields` entry: `plugins.config.<id>.<key>`, overridden by the shell
 *   variable named in its `env` (e.g. sandbox-podman `memory` ← `SANDBOX_MEMORY`);
 *   (llm `providers.azure.key` ← `AZURE_API_KEY`); an old-style `settings.env` entry with a
 *   `path` is read as such a field (normalizeSettings);
 * - a `settings.env` entry (no `path`), or any undeclared variable: `env.<NAME>`. These are
 *   variables some process must find in its environment (cloud credentials of a process plugin,
 *   HTTPS_PROXY): the kernel exports them unless the shell set them.
 * - shell-only variables (`shellOnly`: HARNESS_HOME, HARNESS_CONFIG, HARNESS_PLUGINS) locate the
 *   config file or override a list the Plugins tab edits; the file never holds them.
 *
 * "Set in the shell" means set (non-empty) in the kernel's environment and not exported by the
 * kernel itself from the file's `env:` section.
 *
 * Example:
 *   const opts = optionsOf(manifests)                    // KERNEL_ENV + every plugin's options
 *   applyConfigEnv(config, opts, warn)                    // env: and kernel options into process.env
 *   withShell(m, k.config).config                         // a plugin's config with shell overrides
 *   parseShell({ key: 'pids', type: 'integer' }, '64')    // { value: 64 }
 */
import {
  KERNEL_ENV,
  getPath,
  mask,
  safeKey,
  setPath,
  validEnvKey,
  validateField,
} from './settings.ts'
import type { Field } from '../sdk/settings.ts'

/* eslint-disable @typescript-eslint/no-explicit-any -- config values are whatever the file holds */

/** One option: its shell variable, its place in the config file, its schema. */
export interface Option {
  /** the shell variable that overrides it (also its name in the Config tab) */
  name: string
  /** where the config file holds it */
  path: string[]
  field: Field
  /** 'kernel' or the plugin id */
  owner: string
  /** kernel option, plugin settings field, plugin process variable (settings.env, at env:) */
  kind: 'kernel' | 'field' | 'env'
  /** the file never holds it: only the shell sets it */
  shellOnly: boolean
}

/** The part of a manifest options are read from. */
export interface OptionManifest {
  id: string
  settings?: { fields?: Field[]; env?: Field[] } | undefined
}

/** The part of a manifest `normalizeSettings` rewrites. */
export interface SettingsManifest {
  id: string
  settings?: { fields?: Field[]; env?: Field[]; [k: string]: unknown } | undefined
}

/**
 * Rewrite a manifest's `settings.env` entries that have a `path` as `settings.fields` entries
 * (key = the path, `env` = the variable): an option with a place in the plugin's config is a
 * field, whatever the manifest called it. Older manifests still load, with a warning. What stays
 * in `settings.env` are process variables (no place in the config: `env.<NAME>`).
 */
export function normalizeSettings<M extends SettingsManifest>(
  m: M,
  warn: (s: string) => void = () => {},
): M {
  const env = m.settings?.env
  if (!Array.isArray(env) || !env.some((f) => typeof f?.['path'] === 'string' && f['path'])) {
    return m
  }
  const placed = env.filter((f) => typeof f?.['path'] === 'string' && f['path'])
  warn(
    `plugin "${m.id}": settings.env entries with a path are deprecated; declare them as settings.fields with "env" (${placed.map((f) => f.key).join(', ')})`,
  )
  const fields = [...(m.settings?.fields || [])]
  for (const f of placed) {
    const { path: where, ...rest } = f
    fields.push({ ...rest, key: where as string, env: f.key })
  }
  return {
    ...m,
    settings: { ...m.settings, fields, env: env.filter((f) => !placed.includes(f)) },
  }
}

/**
 * Give each shell variable one owner: the kernel first, then plugins in the order given, fields
 * before `settings.env`. A later claim (a field's `env`, a `settings.env` key), in another plugin
 * or the same one, is dropped with a warning, so one variable never overrides two options. Returns the manifests with the dropped claims removed.
 */
export function claimShellNames<M extends SettingsManifest>(
  manifests: M[],
  warn: (s: string) => void = () => {},
): M[] {
  const owner = new Map<string, string>(KERNEL_ENV.map((f) => [f.key, 'the kernel']))
  return manifests.map((m) => {
    if (!m.settings) {
      return m
    }
    /** Keep the claim when the name is free. */
    const take = (name: string, what: string) => {
      const o = owner.get(name)
      if (o) {
        warn(`plugin "${m.id}": ${what} claims ${name}, already used by ${o}; ignored`)
        return false
      }
      owner.set(name, `${m.id} (${what})`)
      return true
    }
    const fields = (m.settings.fields || []).map((f) => {
      const name = f['env']
      if (typeof name !== 'string' || !name || take(name, `field ${f.key}`)) {
        return f
      }
      const copy: Field = { ...f }
      delete copy['env']
      return copy
    })
    const env = (m.settings.env || []).filter((f) => take(f.key, 'settings.env'))
    return { ...m, settings: { ...m.settings, fields, env } }
  })
}

/**
 * Variables a plugin may read with `k.env` without declaring them as secrets: its process
 * variables (`settings.env`) and the shell variables of its own fields.
 */
export function ownVariables(m: {
  settings?: { fields?: Field[]; env?: Array<{ key: string }> } | undefined
}): string[] {
  const out = (m.settings?.env || []).map((f) => f.key)
  for (const f of m.settings?.fields || []) {
    if (typeof f['env'] === 'string' && f['env']) {
      out.push(f['env'] as string)
    }
  }
  return out
}

/** Names the kernel exported from the config file (so they do not count as "set in the shell"). */
const exported = new Set<string>()

/** Split a dot path. */
const split = (p: string): string[] => String(p).split('.').filter(Boolean)

/**
 * Every option of the kernel and the given plugins. A plugin field without `env` has no shell
 * variable and is not listed (it lives at `plugins.config.<id>.<key>` all the same).
 */
export function optionsOf(manifests: Iterable<OptionManifest>): Option[] {
  const out: Option[] = []
  for (const f of KERNEL_ENV) {
    const shellOnly = Boolean(f['shellOnly']) || typeof f['path'] !== 'string'
    out.push({
      name: f.key,
      path: shellOnly ? [] : split(f['path'] as string),
      field: f,
      owner: 'kernel',
      kind: 'kernel',
      shellOnly,
    })
  }
  for (const raw of manifests) {
    const m = normalizeSettings(raw)
    const base = ['plugins', 'config', m.id]
    for (const f of m.settings?.fields || []) {
      if (typeof f['env'] === 'string' && f['env']) {
        out.push({
          name: f['env'] as string,
          path: [...base, ...split(f.key)],
          field: f,
          owner: m.id,
          kind: 'field',
          shellOnly: false,
        })
      }
    }
    for (const f of m.settings?.env || []) {
      out.push({
        name: f.key,
        path: ['env', f.key],
        field: f,
        owner: m.id,
        kind: 'env',
        shellOnly: false,
      })
    }
  }
  return out
}

/**
 * The shell's value of a variable: set, not empty, and not exported by the kernel from the file.
 */
export function shellValue(name: string): string | undefined {
  if (exported.has(name)) {
    return undefined
  }
  const v = (process.env[name] || '').trim()
  return v ? v : undefined
}

/**
 * Parse a shell value for a field: numbers, booleans (1/0, true/false, yes/no, on/off), lists
 * (a JSON array, else words), JSON objects; anything else stays a string. `envScale` multiplies
 * a number (SANDBOX_IDLE_MIN is minutes, the field `idleMs` milliseconds).
 */
export function parseShell(f: Field, raw: string): { value: unknown } | { error: string } {
  const where = `shell variable for ${f.key}`
  let value: unknown = raw
  switch (f.type) {
    case 'integer':
    case 'number': {
      const n = Number(raw)
      if (!Number.isFinite(n)) {
        return { error: `${where}: "${raw}" is not a number` }
      }
      value = typeof f['envScale'] === 'number' ? n * (f['envScale'] as number) : n
      break
    }
    case 'boolean':
      if (/^(1|true|yes|on)$/i.test(raw)) {
        value = true
      } else if (/^(0|false|no|off)$/i.test(raw)) {
        value = false
      } else {
        return { error: `${where}: "${raw}" is not a boolean (1/0, true/false)` }
      }
      break
    case 'list':
      if (raw.startsWith('[')) {
        try {
          value = JSON.parse(raw)
        } catch {
          return { error: `${where}: not a JSON list` }
        }
      } else {
        value = raw.split(/\s+/).filter(Boolean)
      }
      break
    case 'object':
    case 'json':
      try {
        value = JSON.parse(raw)
      } catch {
        return { error: `${where}: not JSON` }
      }
      break
    default:
      break
  }
  const errors = validateField(fromFile(f, value) as Field, value, where)
  return errors.length ? { error: errors.join('; ') } : { value }
}

/**
 * The field as validated against a file value: a csv field may hold a YAML list.
 */
function fromFile(f: Field, v: unknown): Field {
  return f.type === 'csv' && Array.isArray(v) ? { ...f, type: 'list', item: { type: 'string' } } : f
}

/**
 * A value as an environment string (lists joined with commas, objects as JSON).
 */
export function envString(v: unknown): string {
  if (Array.isArray(v)) {
    return v.map(String).join(',')
  }
  if (v && typeof v === 'object') {
    return JSON.stringify(v)
  }
  return v === undefined || v === null ? '' : String(v)
}

/**
 * A Config-tab string (what the editor sends) as the value the file should hold, by type.
 */
export function fromEditor(f: Field, s: string): { value: unknown } | { error: string } {
  if (f.type === 'csv') {
    return {
      value: s
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean),
    }
  }
  return parseShell(f, s)
}

/**
 * Export the file's `env:` section and the kernel options (`server.port` → PORT, …) into
 * process.env, except names the shell set. Names exported by an earlier call and gone from the
 * file now are removed first, so a kernel restart sees the file as it is. A name in `env:` that is
 * an option with its own place is skipped with a warning (it would be a second place).
 */
export function applyConfigEnv(
  config: Record<string, any>,
  options: Option[],
  warn: (line: string) => void = () => {},
): Record<string, string> {
  for (const name of exported) {
    delete process.env[name]
  }
  exported.clear()
  const out: Record<string, string> = {}
  /** Export one name unless the shell set it. */
  const put = (name: string, v: unknown) => {
    if (shellValue(name) !== undefined) {
      return
    }
    const s = envString(v)
    if (s === '') {
      return
    }
    process.env[name] = s
    exported.add(name)
    out[name] = s
  }
  for (const o of options.filter((x) => x.kind === 'kernel' && !x.shellOnly)) {
    put(o.name, getPath(config, o.path.join('.')))
  }
  const placed = new Map(
    options.filter((o) => o.path[0] !== 'env' && !o.shellOnly).map((o) => [o.name, o]),
  )
  const shellOnly = new Set(options.filter((o) => o.shellOnly).map((o) => o.name))
  const env = config['env']
  if (env !== undefined && env !== null && (typeof env !== 'object' || Array.isArray(env))) {
    warn('config env: must be a mapping of NAME: value; ignored')
    return out
  }
  for (const [name, v] of Object.entries(env || {})) {
    const o = placed.get(name)
    if (o) {
      warn(`config env.${name} ignored: set ${o.path.join('.')} instead`)
    } else if (shellOnly.has(name) || !validEnvKey(name)) {
      warn(`config env.${name} ignored: ${shellOnly.has(name) ? 'shell only' : 'bad name'}`)
    } else {
      put(name, v)
    }
  }
  return out
}

/**
 * A plugin's config with the shell's overrides applied (a copy). Bad shell values are left out and
 * reported in `errors`; `overridden` maps each overridden key (path inside the plugin's config)
 * to its shell variable.
 */
export function withShell(
  m: OptionManifest,
  config: Record<string, any> | undefined,
): { config: Record<string, any>; overridden: Record<string, string>; errors: string[] } {
  const out = structuredClone(config || {})
  const overridden: Record<string, string> = {}
  const errors: string[] = []
  for (const o of optionsOf([m])) {
    if (o.owner !== m.id || o.path[0] !== 'plugins') {
      continue
    }
    const raw = shellValue(o.name)
    if (raw === undefined) {
      continue
    }
    const r = parseShell(o.field, raw)
    if ('error' in r) {
      errors.push(`${o.name}: ${r.error}`)
      continue
    }
    const key = o.path.slice(3).join('.')
    setPath(out, key, r.value)
    overridden[key] = o.name
  }
  return { config: out, overridden, errors }
}

/** A field's shell override as the editor shows it. */
export interface ShellView {
  /** the variable */
  name: string
  /** its value as the shell gave it (masked for secrets) */
  value: string
  /** why the value is ignored (it does not parse for the field) */
  error?: string
}

/**
 * The shell overrides of a list of fields (`env` = the variable), keyed by field key: what the
 * Config tab shows next to a locked field. Values that do not parse are listed with `error`
 * (the file's value stays in effect).
 */
export function shellViews(fields: Field[]): Record<string, ShellView> {
  const out: Record<string, ShellView> = {}
  for (const f of fields) {
    const name = f['env']
    if (typeof name !== 'string' || !name) {
      continue
    }
    const raw = shellValue(name)
    if (raw === undefined) {
      continue
    }
    const r = parseShell(f, raw)
    out[f.key] = {
      name,
      value: f.type === 'secret' ? mask(raw) : raw,
      ...('error' in r ? { error: r.error } : {}),
    }
  }
  return out
}

/** Where an option's value comes from, and what it is (secrets masked). */
export interface OptionState {
  source: 'shell' | 'file' | 'default' | 'unset'
  value: string
  set: boolean
  shell: boolean
}

/**
 * The state of each named option: shell, else file, else declared default. Names in the file's
 * `env:` section that no option declares are included (source "file"). Secrets are masked; an
 * undeclared name that looks like a secret (KEY, TOKEN, …) is masked too.
 */
export function optionStates(
  config: Record<string, any>,
  options: Option[],
): Record<string, OptionState> {
  const out: Record<string, OptionState> = {}
  const secretName = /(KEY|TOKEN|SECRET|PASSWORD)/
  for (const o of options) {
    const shell = shellValue(o.name)
    const file = o.shellOnly ? undefined : getPath(config, o.path.join('.'))
    const d = o.field.default
    const hasFile = file !== undefined && file !== null && envString(file) !== ''
    const hasDefault = d !== undefined && d !== null && d !== ''
    const v = shell !== undefined ? shell : hasFile ? envString(file) : hasDefault ? String(d) : ''
    const source =
      shell !== undefined ? 'shell' : hasFile ? 'file' : hasDefault ? 'default' : 'unset'
    const secret = o.field.type === 'secret'
    out[o.name] = {
      source,
      set: shell !== undefined || hasFile,
      shell: shell !== undefined,
      value: secret && v && source !== 'default' ? mask(v) : v,
    }
  }
  const env = config['env'] && typeof config['env'] === 'object' ? config['env'] : {}
  for (const [name, raw] of Object.entries(env)) {
    if (name in out) {
      continue
    }
    const shell = shellValue(name)
    const v = shell ?? envString(raw)
    out[name] = {
      source: shell !== undefined ? 'shell' : 'file',
      set: true,
      shell: shell !== undefined,
      value: secretName.test(name) && v ? mask(v) : v,
    }
  }
  return out
}

/**
 * A copy of a plugin's config with its secret-typed values masked (for GET /config).
 */
export function maskSecrets(m: OptionManifest, config: Record<string, any>): Record<string, any> {
  const out = structuredClone(config || {})
  for (const key of secretKeys(m, out)) {
    const v = getPath(out, key)
    if (typeof v === 'string' && v) {
      setPath(out, key, mask(v))
    }
  }
  return out
}

/**
 * Put back secrets that come back masked: the editor shows `••••abcd` and saves what it shows.
 */
export function unmaskSecrets(
  m: OptionManifest,
  current: Record<string, any>,
  next: Record<string, any>,
): Record<string, any> {
  const out = structuredClone(next || {})
  for (const key of secretKeys(m, out)) {
    const now = getPath(current, key)
    const v = getPath(out, key)
    if (typeof now === 'string' && now && typeof v === 'string' && v === mask(now)) {
      setPath(out, key, now)
    }
  }
  return out
}

/**
 * Dot paths in `root` that match `base` + `rel`, where a `*` segment of `rel` stands for each key
 * of the object found so far.
 *
 * Example: `expandPaths({ a: { x: {} } }, 'a', '*.key')` → `['a.x.key']`.
 */
export function expandPaths(root: unknown, base: string, rel: string): string[] {
  let paths = [base]
  for (const seg of rel.split('.')) {
    const next: string[] = []
    for (const p of paths) {
      if (seg !== '*') {
        next.push(`${p}.${seg}`)
        continue
      }
      const here = getPath(root, p)
      if (here && typeof here === 'object' && !Array.isArray(here)) {
        next.push(...Object.keys(here).map((k) => `${p}.${k}`))
      }
    }
    paths = next
  }
  return paths.filter(safeKey)
}

/**
 * Keys (inside the plugin's config) of its secret-typed fields and env entries, plus the
 * `secretKeys` of object/json fields expanded against `config`.
 *
 * Example:
 *   secretKeys(llmManifest, { instances: { v: { key: 'sk-x' } } })   // [..., 'instances.v.key']
 */
export function secretKeys(m: OptionManifest, config: Record<string, any>): string[] {
  const fields = normalizeSettings(m).settings?.fields || []
  const own = fields.filter((f) => f.type === 'secret').map((f) => f.key)
  const nested = fields.flatMap((f) =>
    (f.secretKeys || []).flatMap((rel) => expandPaths(config, f.key, rel)),
  )
  return [...own, ...nested]
}
