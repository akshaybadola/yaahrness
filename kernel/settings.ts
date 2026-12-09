/**
 * Settings: typed field schemas (from plugin manifests), validation, the harness env file and
 * atomic writes of harness.config.json. Used by the /config routes and the kernel host.
 *
 * A field: `{key, type, label?, help?, default?, values?, min?, max?, item?, fields?, placeholder?,
 * required?}`. `key` may be a dot path ("limits.judge"). Types: string, text, secret, integer,
 * number, boolean, enum (`values`), csv (comma-separated string), list (`item`: a field without
 * key), object (`fields`), json (anything). Unknown types validate as json.
 *
 * Example:
 *   validateField({ key: 'cpus', type: 'number', min: 0.5 }, 0)  // ['cpus: must be ≥ 0.5']
 *   const st = readEnvFile('/home/me/harness-data/harness.env')  // { AZURE_API_KEY: '…' }
 *   applyEnvFile('/home/me/harness-data')                        // file values into process.env
 */
import fs from 'node:fs'
import { defaultConfigPath } from './configfile.js'
import os from 'node:os'
import path from 'node:path'

/* eslint-disable @typescript-eslint/no-explicit-any */
/** A settings field (from a plugin manifest's `settings.fields` or `settings.env`). */
export interface Field {
  key: string
  type?: string
  label?: string
  help?: string
  default?: unknown
  values?: unknown[]
  min?: number | null
  max?: number | null
  item?: Partial<Field>
  fields?: Field[]
  placeholder?: string
  required?: boolean
  handEdit?: boolean
  group?: string
  [k: string]: unknown
}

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

/** The kernel process environment as started (before any env file was applied). */
const SHELL_ENV: Record<string, string | undefined> = { ...process.env }
/** Keys the env file set in process.env (so removed keys can be restored). */
const applied = new Set<string>()
/** Variable names treated as secrets even without a schema. */
const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSWORD)/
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
    .reduce<any>((o, k) => (o && typeof o === 'object' && Object.hasOwn(o, k) ? o[k] : undefined), obj)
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
    case 'csv':
      return typeof v === 'string' ? [] : bad('must be a string')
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
      out.push(`${where}.${f.key}: invalid key (empty segment, __proto__, prototype or constructor)`)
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
 * Environment variables the kernel and server read (shown in the Config tab, in the section named by
 * `group`, with the plugins' `settings.env`). `default` is the value used when the variable is set
 * nowhere (`process.env.X || default`). Internal variables the harness sets for its own child processes are not listed
 * (see tests/env-declared.test.mjs).
 */
export const KERNEL_ENV: Field[] = [
  {
    key: 'PORT',
    default: 8787,
    type: 'integer',
    min: 1,
    max: 65535,
    group: 'Server',
    placeholder: '8787',
    help: 'Port the web UI and API listen on. Needs a full server restart (npm start), not a kernel reload.',
  },
  {
    key: 'HOST',
    default: '127.0.0.1',
    type: 'string',
    group: 'Server',
    placeholder: '127.0.0.1',
    help: 'Address to bind. Anything but localhost exposes an API that runs code: use with ALLOWED_HOSTS and a firewall. Needs a full server restart.',
  },
  {
    key: 'ALLOWED_HOSTS',
    type: 'csv',
    group: 'Server',
    placeholder: 'myhost:8787',
    help: 'Extra Host header values accepted besides localhost (comma-separated host:port), e.g. when reached through a proxy or another name.',
  },
  {
    key: 'HARNESS_PLUGINS',
    type: 'csv',
    group: 'Kernel',
    placeholder: 'llm,agent-loop,ui-web',
    help: 'Plugins to enable, overriding the Plugins tab (comma-separated ids). Empty: the config file / manifest defaults.',
  },
  {
    key: 'HARNESS_LOG_LEVEL',
    default: 'info',
    type: 'enum',
    values: ['debug', 'info', 'warn', 'error'],
    group: 'Kernel',
    help: 'Level for the terminal and logs/harness.log (default info; config log.level).',
  },
  {
    key: 'HARNESS_KERNEL_LOG_LEVEL',
    default: 'debug',
    type: 'enum',
    values: ['debug', 'info', 'warn', 'error'],
    group: 'Kernel',
    help: 'Level for logs/kernel.log, the detailed file-only log (default debug; config log.kernelLevel).',
  },
  {
    key: 'HARNESS_HOME',
    default: '<repo>/harness-data',
    type: 'string',
    group: 'Kernel',
    placeholder: '<repo>/harness-data',
    help: 'Data folder (sessions, logs, this env file). Read from the shell only: the env file lives inside it.',
  },
]

/** Default path of the harness env file: inside the data folder. */
export const envFilePath = (home: string): string => path.join(home, 'harness.env')

/** Bootstrap file (in the data folder) naming the config and env files chosen in the UI. */
export const locationsPath = (home: string): string => path.join(home, 'locations.json')

/** Shell variables that pick the files; they win over locations.json. */
const LOCATION_VARS = { config: 'HARNESS_CONFIG', env: 'HARNESS_ENV_FILE' } as const

/**
 * Expand a leading `~` and make a path absolute (relative to `base`).
 */
export const resolvePath = (p: string, base: string): string =>
  path.resolve(base, String(p).replace(/^~(?=$|\/)/, os.homedir()))

/**
 * Where the config file and the env file are: the shell (`HARNESS_CONFIG`, `HARNESS_ENV_FILE`),
 * else `<home>/locations.json` (written by the Config tab), else the defaults. Re-read on every
 * kernel start, so a change takes effect after a restart.
 */
export function resolveLocations(root: string, home: string): { config: Location; env: Location } {
  let saved: Record<string, string> = {}
  try {
    saved = JSON.parse(fs.readFileSync(locationsPath(home), 'utf8')) || {}
  } catch {
    /* none yet */
  }
  const defaults: Record<string, string> = { config: defaultConfigPath(root), env: envFilePath(home) }
  const out: Record<string, Location> = {}
  for (const [key, name] of Object.entries(LOCATION_VARS)) {
    const shell = SHELL_ENV[name]
    const source = shell ? 'shell' : saved[key] ? 'file' : 'default'
    const p = shell
      ? resolvePath(shell, root)
      : saved[key]
        ? resolvePath(saved[key], root)
        : (defaults[key] as string)
    out[key] = { path: p, source, default: defaults[key] as string, variable: name }
  }
  return out as { config: Location; env: Location }
}

/**
 * Parse a dotenv-style file: `KEY=value`, `KEY="json-escaped"`, `# comments`.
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
 * Write the env file (mode 0600: it holds API keys).
 */
export function writeEnvFile(file: string, values: Record<string, unknown>): void {
  const lines = [
    '# harness environment; edited from the web UI (Configuration). File values win over the shell.',
  ]
  for (const k of Object.keys(values).sort()) {
    const v = String(values[k])
    lines.push(`${k}=${/^[\w@%+=:,./-]*$/.test(v) ? v : JSON.stringify(v)}`)
  }
  writeAtomic(file, lines.join('\n') + '\n', 0o600)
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
 * traffic goes. Set them by editing the env file. (Finding A: a token holder must not be able to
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
  file: string = 'the env file',
): string | null {
  if (!validEnvKey(key)) {
    return `bad variable name "${key}"`
  }
  const field = fields.find((f) => f.key === key)
  if (HAND_EDIT_ENV.some((re) => re.test(key)) || field?.handEdit) {
    return `${key} decides which programs run: set it by editing ${file}`
  }
  if (!field && !secrets.includes(key)) {
    return `${key} is not declared by the kernel or a plugin (settings.env, capabilities.secrets); add it to ${file} by hand`
  }
  return null
}

/**
 * Put the env file's values into process.env (file wins over the shell); keys removed from the
 * file since the last call go back to their shell value (or are deleted).
 */
export function applyEnvFile(file: string): Record<string, string> {
  const values = readEnvFile(file)
  for (const k of applied) {
    if (!(k in values)) {
      if (k in SHELL_ENV) {
        process.env[k] = SHELL_ENV[k] as string
      } else {
        delete process.env[k]
      }
      applied.delete(k)
    }
  }
  for (const [k, v] of Object.entries(values)) {
    process.env[k] = v
    applied.add(k)
  }
  return values
}

/**
 * Where an env value comes from and what it is (secrets masked). Declared keys (`keys`) are masked
 * only when listed in `secretKeys`; the name guess (KEY/TOKEN/...) is for undeclared keys, so a
 * declared integer like *_MAX_OUTPUT_TOKENS is shown as its number, not "••••".
 */
export function envState(
  envPath: string,
  keys: string[],
  secretKeys: Set<string>,
  defaults: Record<string, unknown> = {},
): Record<string, { source: 'file' | 'shell' | 'default' | 'unset'; value: string; set: boolean; shell: boolean }> {
  const file = readEnvFile(envPath)
  const declared = new Set(keys)
  const out: Record<string, { source: 'file' | 'shell' | 'default' | 'unset'; value: string; set: boolean; shell: boolean }> = {}
  for (const k of new Set([...keys, ...Object.keys(file)])) {
    const inFile = k in file
    const shell = k in SHELL_ENV && SHELL_ENV[k] !== ''
    const dflt = defaults[k] !== undefined && defaults[k] !== null && defaults[k] !== ''
    const v = (inFile ? file[k] : shell ? SHELL_ENV[k] : dflt ? String(defaults[k]) : '') ?? ''
    out[k] = {
      source: inFile ? 'file' : shell ? 'shell' : dflt ? 'default' : 'unset',
      set: inFile || shell,
      shell,
      value:
        (secretKeys.has(k) || (!declared.has(k) && SECRET_NAME.test(k))) && v && (inFile || shell)
          ? mask(v)
          : v,
    }
  }
  return out
}

/**
 * Mask a secret for display.
 */
export const mask = (v: string): string => (v.length > 8 ? `••••${v.slice(-4)}` : '••••')
