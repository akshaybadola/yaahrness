/**
 * Every environment variable the code reads is a declared option (so it has a place in the config
 * file and shows in Settings): in KERNEL_ENV (kernel/settings.ts), a plugin's plugin.json
 * `settings.env`, or the `env` of one of its `settings.fields`. Variables the harness sets for its
 * own child processes are listed in INTERNAL below.
 *
 * Example:
 *   REPO=$PWD node --test tests/env-declared.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { KERNEL_ENV, checkSchema } from '../kernel/settings.ts'

const REPO = process.env.REPO || process.cwd()

/** Read by the code but not user configuration: set by the harness itself, or the OS. */
const INTERNAL = new Set([
  'HOME',
  'PATH',
  'LANG',
  'HARNESS_HOST_GROUP', // kernel → plugin host processes
  'HARNESS_PLUGIN_ID', // kernel → process plugins
  'HARNESS_CAPS_DUMP', // capability test tooling
  'HARNESS_ENV_FILE', // where the old env file was: read by npm run config:migrate only
  // sandbox-egress → its proxy child process
  'EGRESS_ALLOW_FILE',
  'EGRESS_HOST',
  'EGRESS_PORT',
  'EGRESS_PORTS',
  'EGRESS_SECRET',
  'EGRESS_TEST_ALLOW_PRIVATE',
])

/** Names built from a provider prefix in plugins/llm/provider.ts (`${P}_…`). */
const PROVIDERS = ['AZURE', 'OPENAI']

/** Source files under the given folders (no tests, web bundles or dependencies). */
function sources(dirs) {
  const out = []
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (['node_modules', 'dist', 'web', 'tests', 'test', 'vendor'].includes(e.name)) {
        continue
      }
      const p = path.join(d, e.name)
      if (e.isDirectory()) {
        walk(p)
      } else if (/\.(m?js|ts|py|sh)$/.test(e.name)) {
        out.push(p)
      }
    }
  }
  for (const d of dirs) {
    if (fs.existsSync(d)) {
      walk(d)
    }
  }
  return out
}

/** Every env name the code reads, with one file that reads it. */
function used() {
  const res = [
    /(?:process\.env|\benv|\be|environ)\s*(?:\.|\[\s*['"`])([A-Z][A-Z0-9_]{2,})/g,
    /\benv\(\s*['"`]([A-Z][A-Z0-9_]{2,})/g,
    /(?:getenv|environ\.get)\(\s*['"]([A-Z][A-Z0-9_]{2,})/g,
    /\$\{([A-Z][A-Z0-9_]{2,}):-/g, // shell ${NAME:-default}
  ]
  const found = new Map()
  for (const f of sources(['kernel', 'plugins', 'bin', 'scripts'].map((d) => path.join(REPO, d)))) {
    const text = fs.readFileSync(f, 'utf8')
    for (const re of res) {
      for (const m of text.matchAll(re)) {
        found.set(m[1], path.relative(REPO, f))
      }
    }
    for (const m of text.matchAll(/\$\{P\}_([A-Z][A-Z0-9_]+)/g)) {
      for (const P of PROVIDERS) {
        found.set(`${P}_${m[1]}`, path.relative(REPO, f))
      }
    }
  }
  return found
}

/** Declared env fields: kernel + every plugin manifest (fields with `env` under that name). */
function declared() {
  const fields = [...KERNEL_ENV]
  const dir = path.join(REPO, 'plugins')
  for (const id of fs.readdirSync(dir)) {
    const mf = path.join(dir, id, 'plugin.json')
    if (fs.existsSync(mf)) {
      const s = JSON.parse(fs.readFileSync(mf, 'utf8')).settings || {}
      fields.push(...(s.env || []))
      fields.push(...(s.fields || []).filter((f) => f.env).map((f) => ({ ...f, key: f.env })))
    }
  }
  return fields
}

test('every environment variable the code reads is declared for the Config tab', () => {
  const keys = new Set(declared().map((f) => f.key))
  const missing = [...used()]
    .filter(([k]) => !keys.has(k) && !INTERNAL.has(k))
    .map(([k, f]) => `${k} (${f})`)
  assert.deepEqual(
    missing,
    [],
    'declare these in plugin.json settings (env, or a field env) or KERNEL_ENV',
  )
})

test('declared env fields are valid, unique and documented', () => {
  const fields = declared()
  assert.deepEqual(checkSchema(fields, 'env'), [])
  const undocumented = fields.filter((f) => !f.help).map((f) => f.key)
  assert.deepEqual(undocumented, [], 'every env field needs help text')
})
