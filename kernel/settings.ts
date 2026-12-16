/**
 * Settings: typed field schemas (from plugin manifests), validation, the kernel's own options and
 * where the config file is. Used by the /config routes, the kernel host and kernel/options.ts.
 *
 * A field: `{key, type, label?, help?, default?, values?, min?, max?, item?, fields?, placeholder?,
 * required?}`. `key` may be a dot path ("limits.judge"). Types: string, text, secret, integer,
 * number, boolean, enum (`values`), csv (comma-separated string), list (`item`: a field without
 * key), object (`fields`), json (anything). Unknown types validate as json.
 *
 * Example:
 *   validateField({ key: 'cpus', type: 'number', min: 0.5 }, 0)  // ['cpus: must be ≥ 0.5']
 *   resolveLocations('/repo', '/repo/harness-data').config.path  // '/repo/harness.config.yaml'
 *   readEnvFile('/old/harness.env')   // { AZURE_API_KEY: '…' } (only `npm run config:migrate`)
 */
import fs from 'node:fs'
import { defaultConfigPath } from './configfile.ts'
import os from 'node:os'
import path from 'node:path'

import type { Field } from '../sdk/settings.ts'

export type { Field }

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface Location {
  path: string
  source: 'shell' | 'file' | 'default'
  default: string
  variable: string
}

/** Dot-path segments that would reach an object's prototype: never valid in a settings key. */
const PROTO_KEYS = new Set(['__proto__', 'prototype', 'constructor'])
/** Is every segment of a dot-path key an ordinary property name? */
export const safeKey = (key: string): boolean =>
  typeof key === 'string' && key.split('.').every((p) => p !== '' && !PROTO_KEYS.has(p))

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
export const TYPES: readonly string[] = [
  'string',
  'text',
  'secret',
  'integer',
  'number',
  'boolean',
  'enum',
  'csv',
  'list',
  'object',
  'json',
]

/**
 * Read a dot-path value.
 */
export function getPath(obj: unknown, key: string): any {
  if (!safeKey(key)) {
    return undefined
  }
  return key
    .split('.')
    .reduce<any>(
      (o, k) => (o && typeof o === 'object' && Object.hasOwn(o, k) ? o[k] : undefined),
      obj,
    )
}

/**
 * Set (or with `undefined`, delete) a dot-path value, creating objects on the way. Empty parent
 * objects left by a delete are removed.
 */
export function setPath(obj: Record<string, any>, key: string, value: unknown): void {
  if (!safeKey(key)) {
    // a manifest field "__proto__.x" would otherwise write to Object.prototype in the kernel
    throw new Error(`invalid settings key "${key}"`)
  }
  const parts = key.split('.')
  const stack: Record<string, any>[] = [obj]
  let o = obj
  for (const p of parts.slice(0, -1)) {
    if (!o[p] || typeof o[p] !== 'object' || Array.isArray(o[p])) {
      if (value === undefined) {
        return
      }
      o[p] = {}
    }
    o = o[p]
    stack.push(o)
  }
  const last = parts[parts.length - 1] as string
  if (value === undefined) {
    delete o[last]
    for (let i = parts.length - 2; i >= 0; i--) {
      if (Object.keys(stack[i + 1] as object).length) {
        break
      }
      delete (stack[i] as Record<string, any>)[parts[i] as string]
    }
  } else {
    o[last] = value
  }
}

/**
 * Errors for one value against one field (empty when valid). `undefined`/`null` mean "unset".
 */
export function validateField(f: Field, v: any, where: string = f.key): string[] {
  if (v === undefined || v === null) {
    return f.required ? [`${where}: required`] : []
  }
  const bad = (m: string) => [`${where}: ${m}`]
  switch (f.type) {
    case 'string':
    case 'text':
    case 'secret':
      return typeof v === 'string' ? [] : bad('must be a string')
    case 'csv':
      // comma-separated text, or (as the editor and config:migrate write it) a list of strings
      return typeof v === 'string' || (Array.isArray(v) && v.every((x) => typeof x === 'string'))
        ? []
        : bad('must be a list of strings')
    case 'integer':
    case 'number': {
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        return bad('must be a number')
      }
      if (f.type === 'integer' && !Number.isInteger(v)) {
        return bad('must be a whole number')
      }
      if (f.min != null && v < f.min) {
        return bad(`must be ≥ ${f.min}`)
      }
      if (f.max != null && v > f.max) {
        return bad(`must be ≤ ${f.max}`)
      }
      return []
    }
    case 'boolean':
      return typeof v === 'boolean' ? [] : bad('must be true or false')
    case 'enum':
      return (f.values || []).includes(v)
        ? []
        : bad(`must be one of ${(f.values || []).join(', ')}`)
    case 'list':
      if (!Array.isArray(v)) {
        return bad('must be a list')
      }
      return v.flatMap((x: unknown, i: number) =>
        validateField({ ...(f.item || { type: 'json' }), key: '' } as Field, x, `${where}[${i}]`),
      )
    case 'object':
      if (!v || typeof v !== 'object' || Array.isArray(v)) {
        return bad('must be an object')
      }
      return (f.fields || []).flatMap((sub) =>
        validateField(sub, getPath(v, sub.key), `${where}.${sub.key}`),
      )
    default:
      return []
  }
}

/**
 * Check a schema itself (from a manifest): unique keys, known types, enum values present.
 */
export function checkSchema(fields: unknown, where: string = 'settings'): string[] {
  if (!Array.isArray(fields)) {
    return [`${where}: must be a list of fields`]
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const f of fields as Field[]) {
    if (!f || typeof f.key !== 'string' || !f.key) {
      out.push(`${where}: a field has no key`)
      continue
    }
    if (!safeKey(f.key)) {
      out.push(
        `${where}.${f.key}: invalid key (empty segment, __proto__, prototype or constructor)`,
      )
      continue
    }
    if (seen.has(f.key)) {
      out.push(`${where}.${f.key}: duplicate key`)
    }
    seen.add(f.key)
    if (!TYPES.includes(String(f.type))) {
      out.push(`${where}.${f.key}: unknown type "${f.type}"`)
    }
    if (f.type === 'enum' && !Array.isArray(f.values)) {
      out.push(`${where}.${f.key}: enum needs values`)
    }
    if (f.type === 'object') {
      out.push(...checkSchema(f.fields || [], `${where}.${f.key}`))
    }
  }
  return out
}

/**
 * Apply edited values to a plugin's config. Keys outside the schema are kept as they are.
 */
export function applyValues(
  current: Record<string, any> | undefined,
  fields: Field[],
  values: Record<string, unknown> | undefined,
): { config: Record<string, any>; errors: string[] } {
  const config = structuredClone(current || {})
  const byKey = new Map(fields.map((f) => [f.key, f]))
  const errors: string[] = []
  for (const [key, v] of Object.entries(values || {})) {
    const f = byKey.get(key)
    if (!f || !safeKey(key)) {
      errors.push(`${key}: not a setting of this plugin`)
      continue
    }
    const val = v === null || v === '' ? undefined : v
    errors.push(...validateField(f, val))
    setPath(config, key, val)
  }
  return { config, errors }
}

/**
 * Write JSON atomically (temp file + rename), 2-space indented.
 */
export function writeJsonAtomic(file: string, data: unknown, mode: number = 0o644): void {
  writeAtomic(file, JSON.stringify(data, null, 2) + '\n', mode)
}

/**
 * Write a text file atomically.
 */
function writeAtomic(file: string, text: string, mode: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, text, { mode })
  fs.renameSync(tmp, file)
}

/**
 * The kernel's and server's own options that have a shell variable (shown in the Config tab, in
 * `section`, under `group`). `path` is where the config file holds one; the variable named by `key` overrides it
 * from the shell. `shellOnly` ones are never in the file: they say where the file is, or override
 * a list the Plugins tab edits. `default` is used when neither sets it. Internal variables the
 * harness sets for its own child processes are not listed (see tests/env-declared.test.mjs).
 */
export const KERNEL_ENV: Field[] = [
  {
    key: 'PORT',
    label: 'Port',
    path: 'server.port',
    default: 8787,
    type: 'integer',
    min: 1,
    max: 65535,
    section: 'Server',
    placeholder: '8787',
    help: 'Port the web UI and API listen on. Needs a full server restart (npm start), not a kernel reload.',
  },
  {
    key: 'HOST',
    label: 'Bind address',
    path: 'server.host',
    default: '127.0.0.1',
    type: 'string',
    section: 'Server',
    placeholder: '127.0.0.1',
    help: 'Address to bind. Anything but localhost exposes an API that runs code: use with ALLOWED_HOSTS and a firewall. Needs a full server restart.',
  },
  {
    key: 'ALLOWED_HOSTS',
    label: 'Allowed Host headers',
    path: 'server.allowedHosts',
    type: 'csv',
    section: 'Server',
    placeholder: 'myhost:8787',
    help: 'Extra Host header values accepted besides localhost (host:port each), e.g. when reached through a proxy or another name.',
  },
  {
    key: 'HARNESS_SOCKET',
    label: 'Unix socket',
    shellOnly: true,
    type: 'string',
    section: 'Server',
    placeholder: '/run/user/1000/harness/alice.sock',
    help: 'Shell only (or serve.ts --socket <path>): listen on this unix socket (mode 0600) instead of TCP, for the multi-user gateway. PORT and HOST are then not used.',
  },
  {
    key: 'HARNESS_PLUGINS',
    label: 'Enabled plugins (shell)',
    shellOnly: true,
    type: 'csv',
    section: 'Kernel',
    group: 'Shell only',
    placeholder: 'llm,agent-loop,ui-web',
    help: 'Shell only: plugins to enable, overriding plugins.enabled (the Plugins tab).',
  },
  {
    key: 'HARNESS_LOG_LEVEL',
    label: 'Log level',
    path: 'log.level',
    default: 'info',
    type: 'enum',
    values: ['debug', 'info', 'warn', 'error'],
    section: 'Kernel',
    group: 'Logs',
    help: 'Level for the terminal and logs/harness.log.',
  },
  {
    key: 'HARNESS_KERNEL_LOG_LEVEL',
    label: 'Kernel log level',
    path: 'log.kernelLevel',
    default: 'debug',
    type: 'enum',
    values: ['debug', 'info', 'warn', 'error'],
    section: 'Kernel',
    group: 'Logs',
    help: 'Level for logs/kernel.log, the detailed file-only log.',
  },
  {
    key: 'HARNESS_HOME',
    label: 'Data folder',
    shellOnly: true,
    default: '<repo>/harness-data',
    type: 'string',
    section: 'Kernel',
    group: 'Shell only',
    placeholder: '<repo>/harness-data',
    help: 'Shell only: data folder (sessions, logs, the API token).',
  },
  {
    key: 'HARNESS_CONFIG',
    label: 'Config file',
    shellOnly: true,
    default: '<repo>/harness.config.yaml',
    type: 'string',
    section: 'Kernel',
    group: 'Shell only',
    placeholder: '<repo>/harness.config.yaml',
    help: 'Shell only: the config file (wins over the one chosen under General).',
  },
]

/**
 * Kernel options the config file holds that have no shell variable (docs/SECURITY.md,
 * docs/PLUGIN_CONTRACT.md); `key` is the path. `handEdit` ones decide what code runs and with
 * which privileges: the Config tab shows them read-only (edit the file).
 */
export const KERNEL_FILE_OPTIONS: Field[] = [
  {
    key: 'log.file',
    label: 'Write log files',
    type: 'boolean',
    default: true,
    section: 'Kernel',
    group: 'Logs',
    help: 'Write logs/harness.log and logs/kernel.log in the data folder.',
  },
  {
    key: 'log.kernelFile',
    label: 'Write kernel.log',
    type: 'boolean',
    default: true,
    section: 'Kernel',
    group: 'Logs',
    help: 'Write the detailed logs/kernel.log.',
  },
  {
    key: 'log.console',
    label: 'Terminal log output',
    type: 'enum',
    values: ['stdout', 'stderr', 'off'],
    default: 'stdout',
    section: 'Kernel',
    group: 'Logs',
    help: 'Where terminal log lines go (off: nowhere).',
  },
  {
    key: 'pluginDirs',
    label: 'Extra plugin folders',
    type: 'list',
    item: { type: 'string' },
    default: [],
    handEdit: true,
    section: 'Security',
    group: 'Plugins',
    help: 'Extra plugin folders, e.g. ["examples/plugins", "~/src/my-plugins"].',
  },
  {
    key: 'plugins.trusted',
    label: 'In-process (trusted) plugin folders',
    type: 'list',
    item: { type: 'string' },
    default: ['plugins'],
    handEdit: true,
    section: 'Security',
    group: 'Plugins',
    help: 'Folders whose plugins run in-process with full kernel privileges (only plugins directly inside).',
  },
  {
    key: 'plugins.runtime',
    label: 'Plugin runtimes',
    type: 'json',
    default: {},
    handEdit: true,
    section: 'Security',
    group: 'Plugins',
    help: 'Where a Node plugin runs instead of its default, e.g. {"sandbox-console": "host:console"} (a plugin host).',
  },
  {
    key: 'plugins.grants',
    label: 'Operator grants',
    type: 'json',
    default: {},
    handEdit: true,
    section: 'Security',
    group: 'Plugins',
    help: 'Capabilities the operator adds to a plugin\'s declaration, e.g. {"sandbox-console": {"approvals": {"grant": ["sandbox_console_*", "bash"]}}}.',
  },
  {
    key: 'plugins.approvedMounts',
    label: 'Approved folders',
    type: 'json',
    default: {},
    handEdit: true,
    section: 'Security',
    group: 'Plugins',
    help: 'Folders the user approved per plugin (Settings → Plugins → Folder access writes this).',
  },
  {
    key: 'plugins.blobs.maxBytes',
    label: 'Largest plugin blob (bytes)',
    type: 'integer',
    min: 1,
    default: 536870912,
    section: 'Security',
    group: 'Plugins',
    help: 'Largest streamed blob a plugin may upload (bytes).',
  },
  {
    key: 'capabilities.undeclared',
    label: 'Undeclared capabilities',
    type: 'enum',
    values: ['deny', 'warn', 'allow'],
    default: 'deny',
    handEdit: true,
    section: 'Security',
    group: 'Capabilities',
    help: 'What happens when a plugin uses a capability it did not declare (deny: refused; a plugin without a capabilities block fails to load).',
  },
  {
    key: 'capabilities.mode',
    label: 'Capability enforcement',
    type: 'enum',
    values: ['enforce', 'warn'],
    default: 'enforce',
    handEdit: true,
    section: 'Security',
    group: 'Capabilities',
    help: 'warn: log capability violations of declared plugins instead of refusing them.',
  },
  {
    key: 'capabilities.netAllowPrivate',
    label: 'Plugin egress to private addresses',
    type: 'boolean',
    default: false,
    handEdit: true,
    section: 'Security',
    group: 'Capabilities',
    help: 'Let the plugin egress proxy reach private addresses (tests only).',
  },
  {
    key: 'managed',
    label: 'Managed mode',
    type: 'boolean',
    default: false,
    handEdit: true,
    section: 'Security',
    group: 'Multi-user',
    help: 'A kernel run for one user behind the login gateway (docs/MANAGED_MODE.md): settings, logs, folder approvals and plugin grants are read-only or off, and options that raise plugin privileges are refused. Set by the config the gateway generates.',
  },
  {
    key: 'plugins.hostPermissions',
    label: 'Node permission model for plugin hosts',
    type: 'boolean',
    default: true,
    handEdit: true,
    section: 'Security',
    group: 'Confinement',
    help: 'Start plugin hosts with Node --permission, inside the bwrap sandbox as an inner layer (false is refused by confine.require strict).',
  },
  {
    key: 'plugins.confine.mode',
    label: 'Plugin confinement',
    type: 'enum',
    values: ['auto', 'bwrap', 'none'],
    default: 'auto',
    handEdit: true,
    section: 'Security',
    group: 'Confinement',
    help: 'Process plugins and plugin hosts under bubblewrap: auto (when it works, else a warning), bwrap (required), none.',
  },
  {
    key: 'plugins.confine.require',
    label: 'Required confinement',
    type: 'enum',
    values: ['off', 'process', 'strict'],
    default: 'off',
    handEdit: true,
    section: 'Security',
    group: 'Confinement',
    help: 'Refuse to start with weaker confinement than this (docs/SECURITY.md).',
  },
  {
    key: 'plugins.confine.ro',
    label: 'Extra read-only folders',
    type: 'list',
    item: { type: 'string' },
    default: [],
    handEdit: true,
    section: 'Security',
    group: 'Confinement',
    help: 'Extra folders mounted read-only into every confined process plugin.',
  },
  {
    key: 'plugins.confine.python',
    label: 'Mount Python import folders',
    type: 'boolean',
    default: true,
    handEdit: true,
    section: 'Security',
    group: 'Confinement',
    help: "Mount a Python plugin's import folders read-only (found by running its interpreter once).",
  },
]

/**
 * Every kernel option the config file holds, keyed by its path, as one list of fields: the ones
 * with a shell variable (KERNEL_ENV, `env` = the variable) and the file-only ones. Shell-only
 * variables are not included (the file never holds them).
 */
export function kernelFields(): Field[] {
  const withShell = KERNEL_ENV.filter((f) => !f['shellOnly'] && typeof f['path'] === 'string').map(
    (f) => {
      const { path: where, ...rest } = f
      return { ...rest, key: where as string, env: f.key }
    },
  )
  return [...withShell, ...KERNEL_FILE_OPTIONS]
}

/** Where the env file was before the config file held everything (`npm run config:migrate`). */
export const legacyEnvPath = (home: string): string => path.join(home, 'harness.env')

/** Bootstrap file (in the data folder) naming the config file chosen in the UI. */
export const locationsPath = (home: string): string => path.join(home, 'locations.json')

/** Shell variable that picks the config file; it wins over locations.json. */
const LOCATION_VARS = { config: 'HARNESS_CONFIG' } as const

/**
 * Expand a leading `~` and make a path absolute (relative to `base`).
 */
export const resolvePath = (p: string, base: string): string =>
  path.resolve(base, String(p).replace(/^~(?=$|\/)/, os.homedir()))

/**
 * Where the config file is: the shell (`HARNESS_CONFIG`), else `<home>/locations.json` (written by
 * the Config tab), else the default. Re-read on every kernel start, so a change takes effect after
 * a restart.
 */
export function resolveLocations(root: string, home: string): { config: Location } {
  let saved: Record<string, string> = {}
  try {
    saved = JSON.parse(fs.readFileSync(locationsPath(home), 'utf8')) || {}
  } catch {
    /* none yet */
  }
  const name = LOCATION_VARS.config
  const shell = (process.env[name] || '').trim()
  const fallback = defaultConfigPath(root)
  const source = shell ? 'shell' : saved['config'] ? 'file' : 'default'
  const p = shell
    ? resolvePath(shell, root)
    : saved['config']
      ? resolvePath(saved['config'], root)
      : fallback
  return { config: { path: p, source, default: fallback, variable: name } }
}

/**
 * Parse a dotenv-style file: `KEY=value`, `KEY="json-escaped"`, `# comments` (the old harness.env;
 * read only by `npm run config:migrate`).
 */
export function readEnvFile(file: string): Record<string, string> {
  let text = ''
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return {}
  }
  const out: Record<string, string> = {}
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) {
      continue
    }
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/)
    if (!m || m[1] === undefined) {
      continue
    }
    let v = m[2] ?? ''
    if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) {
      try {
        v = JSON.parse(v)
      } catch {
        v = v.slice(1, -1)
      }
    } else if (v.startsWith("'") && v.endsWith("'") && v.length >= 2) {
      v = v.slice(1, -1)
    }
    out[m[1]] = v
  }
  return out
}

/**
 * Validate an env key.
 */
export const validEnvKey = (key: string): boolean =>
  KEY_RE.test(key) &&
  !key.startsWith('HARNESS_HOME') &&
  !(Object.values(LOCATION_VARS) as string[]).includes(key)

/**
 * Variables the API never writes, declared or not: they decide which programs run, how, or where
 * traffic goes. Set them by editing the config file. (Finding A: a token holder must not be able to
 * turn a settings write into code execution on the next restart.)
 */
export const HAND_EDIT_ENV: readonly RegExp[] = [
  /^PATH$/,
  /^LD_/,
  /^DYLD_/,
  /^NODE_/,
  /^NPM_/i,
  /^PYTHON/,
  /^PERL5?(LIB|OPT)$/,
  /^RUBY(LIB|OPT)$/,
  /^JAVA_TOOL_OPTIONS$/,
  /_PROXY$/i,
  /^BASH_ENV$/,
  /^ENV$/,
  /^SHELL$/,
  /^HOME$/,
  /^IFS$/,
  /^GIT_/,
  /^SSH_/,
  /^XDG_/,
  /^TMPDIR$/,
  /^SANDBOX_RUN_ARGS$/,
  // libc / loader / resolver
  /^GCONV_PATH$/,
  /^GLIBC_TUNABLES$/,
  /^MALLOC_/,
  /^LOCPATH$/,
  /^HOSTALIASES$/,
  /^RES_OPTIONS$/,
  /^LOCALDOMAIN$/,
  // TLS trust (a CA swap is a silent man in the middle)
  /^OPENSSL_/,
  /^SSL_CERT_(FILE|DIR)$/,
  /^CURL_CA_BUNDLE$/,
  /^REQUESTS_CA_BUNDLE$/,
  // package managers and interpreters' own config
  /^PIP_/,
  /^UV_/,
  /^CONDA_/,
  // the container engine the sandbox runs (where podman connects, which config it reads)
  /^CONTAINERS?_/,
  /^PODMAN_/,
  /^DOCKER_/,
  // programs shells start
  /^PROMPT_COMMAND$/,
  /^PS4$/,
  /^(EDITOR|VISUAL|PAGER|BROWSER)$/,
]

/**
 * Why `PUT /config/env` may not set `key`, or null when it may. Allowed: variables the kernel or a
 * plugin declares (`settings.env`, `capabilities.secrets`), except hand-edit-only ones
 * (HAND_EDIT_ENV, or a field with `"handEdit": true`).
 */
export function envKeyRefusal(
  key: string,
  fields: Array<{ key: string; handEdit?: boolean }>,
  secrets: string[] = [],
  file: string = 'the config file',
): string | null {
  if (!validEnvKey(key)) {
    return `bad variable name "${key}"`
  }
  const field = fields.find((f) => f.key === key)
  if (HAND_EDIT_ENV.some((re) => re.test(key)) || field?.handEdit) {
    return `${key} decides which programs run: set it by editing ${file}`
  }
  if (!field && !secrets.includes(key)) {
    return `${key} is not declared by the kernel or a plugin (settings.env, capabilities.secrets); add it under env: in ${file} by hand`
  }
  return null
}

/**
 * Mask a secret for display.
 */
export const mask = (v: string): string => (v.length > 8 ? `••••${v.slice(-4)}` : '••••')
