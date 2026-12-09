#!/usr/bin/env node
/**
 * Move every setting into the one config file (harness.config.yaml):
 * - the old env file (`<home>/harness.env`, or the one locations.json / HARNESS_ENV_FILE named):
 *   each variable goes where the config file holds that option (`PORT` → `server.port`,
 *   `AZURE_API_KEY` → `plugins.config.llm.providers.azure.key`, `SANDBOX_MEMORY` →
 *   `plugins.config.sandbox-podman.memory`, …); anything else under `env:`;
 * - a JSON config (harness.config.json, deprecated) becomes harness.config.yaml;
 * - `<home>/sandbox.env` (container variables sandbox-podman used to pick up by itself) goes into
 *   `plugins.config.sandbox-podman.env`.
 * A value the config file already has is kept (it was in effect) and the other one reported. Old
 * files are renamed to `*.migrated`; the config file is written 0600 (it holds API keys). Values of
 * secrets are never printed.
 *
 * Example:
 *   npm run config:migrate               # in the project root
 *   npm run config:migrate -- --dry-run  # show what would move, change nothing
 */
import fs from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'
import { project } from './config-lib.mjs'
import { isJsonConfig, writeConfig } from '../kernel/configfile.ts'
import { getPath, legacyEnvPath, locationsPath, readEnvFile, setPath } from '../kernel/settings.ts'
import { envString, parseShell } from '../kernel/options.ts'

const dry = process.argv.includes('--dry-run')
const p = project()
const config = structuredClone(p.config)
const report = []
const moved = []

/** Note one line of the report. */
const say = (line) => report.push(line)

// ---- where things are
const saved = readLocations()
const envFile = process.env.HARNESS_ENV_FILE
  ? path.resolve(p.root, process.env.HARNESS_ENV_FILE)
  : saved.env
    ? path.resolve(p.root, saved.env)
    : legacyEnvPath(p.home)
const fromJson = isJsonConfig(p.configPath)
const target = fromJson ? p.configPath.replace(/\.json$/i, '.yaml') : p.configPath
if (fromJson && fs.existsSync(target)) {
  console.error(`${target} exists already: merge ${p.configPath} into it by hand`)
  process.exit(1)
}

// ---- the env file
const vars = fs.existsSync(envFile) ? readEnvFile(envFile) : {}
const byName = new Map()
for (const o of p.options) {
  if (!byName.has(o.name)) {
    byName.set(o.name, o)
  }
}
for (const [name, raw] of Object.entries(vars)) {
  moveVar(name, raw)
}

// ---- <home>/sandbox.env: the container environment
const sandboxEnv = path.join(p.home, 'sandbox.env')
const podman = config.plugins?.config?.['sandbox-podman'] || {}
let sandboxMoved = false
if (fs.existsSync(sandboxEnv) && !podman.envFile) {
  const lines = readEnvFile(sandboxEnv)
  const env = { ...(podman.env || {}) }
  for (const [k, v] of Object.entries(lines)) {
    if (k in env) {
      say(`  kept  sandbox-podman env.${k} (config file); ${path.basename(sandboxEnv)} differs`)
    } else {
      env[k] = v
      say(`  moved ${k} (sandbox.env) -> plugins.config.sandbox-podman.env.${k}`)
    }
  }
  setPath(config, 'plugins.config.sandbox-podman.env', env)
  sandboxMoved = true
}

// ---- nothing to do?
if (!Object.keys(vars).length && !fromJson && !sandboxMoved) {
  console.log(`nothing to migrate: ${p.configPath} already holds everything`)
  process.exit(0)
}
console.log(`${dry ? 'would write' : 'writing'} ${target}`)
for (const line of report) {
  console.log(line)
}
if (dry) {
  process.exit(0)
}

// ---- write, then move the old files aside
if (fromJson || !fs.existsSync(target)) {
  const header =
    '# Harness configuration: every setting, API keys included (keep it private: mode 0600).\n' +
    '# A shell variable overrides the option it names (see harness.config.example.yaml).\n'
  fs.writeFileSync(target, header + YAML.stringify(config, { lineWidth: 0 }), { mode: 0o600 })
  fs.chmodSync(target, 0o600)
} else {
  writeConfig(target, config)
}
const renamed = []
for (const [file, done] of [
  [envFile, Object.keys(vars).length > 0 || fs.existsSync(envFile)],
  [p.configPath, fromJson],
  [sandboxEnv, sandboxMoved],
]) {
  if (done && fs.existsSync(file)) {
    fs.renameSync(file, `${file}.migrated`)
    renamed.push(`${file} -> ${path.basename(file)}.migrated`)
  }
}
if ('env' in saved || (fromJson && saved.config)) {
  delete saved.env
  if (fromJson && saved.config) {
    saved.config = target
  }
  fs.writeFileSync(locationsPath(p.home), JSON.stringify(saved, null, 2) + '\n')
}
for (const line of renamed) {
  console.log(`  renamed ${line}`)
}
console.log('done. Restart the server (npm start) to use it.')
if (renamed.length) {
  console.log('Delete the *.migrated files once you have checked the result: they hold your keys.')
}

/**
 * Move one variable of the env file to its place in the config.
 */
function moveVar(name, raw) {
  const o = byName.get(name)
  const secret = o?.field.type === 'secret' || /(KEY|TOKEN|SECRET|PASSWORD)/.test(name)
  if (o?.shellOnly) {
    if (name === 'HARNESS_PLUGINS' && !config.plugins?.enabled && raw.trim()) {
      setPath(
        config,
        'plugins.enabled',
        raw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      )
      say(`  moved ${name} -> plugins.enabled`)
    } else {
      say(`  skipped ${name}: read from the shell only (set it there if you need it)`)
    }
    return
  }
  const where = o ? o.path.join('.') : `env.${name}`
  const have = getPath(config, where)
  if (have !== undefined) {
    const same = envString(have) === raw
    say(
      `  kept  ${where} (config file); ${name} in the env file ${same ? 'repeats it' : 'differs'}`,
    )
    return
  }
  let value = raw
  if (o) {
    if (raw === '' && (o.field.default === undefined || o.field.default === '')) {
      say(`  skipped ${name}: empty`)
      return
    }
    const r = parseShell(o.field, raw)
    if ('error' in r) {
      say(`  skipped ${name}: ${r.error}`)
      return
    }
    value =
      o.field.type === 'csv'
        ? raw
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : r.value
  }
  setPath(config, where, value)
  moved.push(name)
  say(`  moved ${name}${secret ? ' (secret)' : ` = ${JSON.stringify(value)}`} -> ${where}`)
}

/** `<home>/locations.json`, or {}. */
function readLocations() {
  try {
    return JSON.parse(fs.readFileSync(locationsPath(p.home), 'utf8')) || {}
  } catch {
    return {}
  }
}
