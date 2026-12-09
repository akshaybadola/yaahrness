/**
 * Every option is declared once and shows up everywhere it should: in harness.config.example.yaml
 * at its place, exactly once in what the Settings dialog gets (GET /config: the kernel's options,
 * a plugin's fields, or a variable by name), and with its shell variable when it has one. No shell
 * variable overrides two options, and the docs name no variable that is not declared.
 *
 * Example:
 *   REPO=$PWD node --test tests/options-coverage.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'
import { discover } from '../kernel/plugins.ts'
import { KERNEL_ENV, kernelFields } from '../kernel/settings.ts'
import { boot, REPO } from './helpers.mjs'
import { INTERNAL } from './env-internal.mjs'

/** The harness's own plugins, as the kernel reads them (old-style entries normalized). */
const manifests = () =>
  [...discover([path.join(REPO, 'plugins')]).values()]
    .filter((m) => !('error' in m))
    .sort((a, b) => a.id.localeCompare(b.id))

/**
 * Every option: `{place, env}` where `place` is its path in the config file (`shell:<NAME>` for
 * the shell-only kernel variables) and `env` its shell variable (or undefined).
 */
function expected() {
  const out = []
  for (const f of kernelFields()) {
    out.push({ place: f.key, env: f.env })
  }
  for (const f of KERNEL_ENV.filter((x) => x.shellOnly)) {
    out.push({ place: `shell:${f.key}`, env: f.key })
  }
  for (const m of manifests()) {
    for (const f of m.settings?.fields || []) {
      out.push({ place: `plugins.config.${m.id}.${f.key}`, env: f.env })
    }
    for (const f of m.settings?.env || []) {
      out.push({ place: `env.${f.key}`, env: f.key })
    }
  }
  return out
}

/** Does a dot path exist in an object (a null value counts)? */
function has(obj, place) {
  let o = obj
  for (const k of place.split('.')) {
    if (!o || typeof o !== 'object' || !Object.hasOwn(o, k)) {
      return false
    }
    o = o[k]
  }
  return true
}

/** The example file with every option line uncommented (a valid config). */
const example = () =>
  YAML.parse(
    fs
      .readFileSync(path.join(REPO, 'harness.config.example.yaml'), 'utf8')
      .split('\n')
      .filter((l) => !l.startsWith('##'))
      .map((l) => l.replace(/^# /, ''))
      .join('\n'),
  )

test('no shell variable is declared for two options', () => {
  // as written in plugin.json (the kernel drops a second claim with a warning)
  const names = KERNEL_ENV.map((f) => f.key)
  for (const id of fs.readdirSync(path.join(REPO, 'plugins'))) {
    const mf = path.join(REPO, 'plugins', id, 'plugin.json')
    const s = fs.existsSync(mf) ? JSON.parse(fs.readFileSync(mf, 'utf8')).settings || {} : {}
    names.push(...(s.fields || []).map((f) => f.env).filter(Boolean))
    names.push(...(s.env || []).map((f) => f.key))
  }
  const twice = names.filter((n, i) => names.indexOf(n) !== i)
  assert.deepEqual(twice, [])
})

test('every option is in harness.config.example.yaml, and the example holds nothing else', () => {
  const ex = example()
  const places = expected()
    .map((o) => o.place)
    .filter((p) => !p.startsWith('shell:'))
  assert.deepEqual(
    places.filter((p) => !has(ex, p)),
    [],
    'missing from the example: npm run config:example',
  )
  // walk the example: every leaf is an option (plugins.enabled is the Plugins tab's list)
  const known = new Set([...places, 'plugins.enabled'])
  const stray = []
  /** Collect example paths that are no option and hold no option. */
  const walk = (o, prefix) => {
    for (const [k, v] of Object.entries(o)) {
      const p = prefix ? `${prefix}.${k}` : k
      if (known.has(p)) {
        continue
      }
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        walk(v, p)
      } else {
        stray.push(p)
      }
    }
  }
  walk(ex, '')
  assert.deepEqual(stray, [], 'in the example but not an option')
})

test('GET /config shows every option exactly once, with its shell variable', async () => {
  const b = await boot()
  try {
    const v = (await b.api('GET', '/config')).json
    const shown = []
    for (const f of v.kernel.fields) {
      shown.push({ place: f.key, env: f.env, where: 'Config tab' })
    }
    for (const p of v.plugins.filter((x) => !x.id.startsWith('!'))) {
      for (const f of p.fields) {
        const where = p.section ? `Config tab (${p.section})` : `Plugins card ${p.id}`
        shown.push({ place: `plugins.config.${p.id}.${f.key}`, env: f.env, where })
      }
    }
    for (const f of v.envFields) {
      shown.push({ place: f.path || `shell:${f.key}`, env: f.key, where: 'Config tab' })
    }
    // only the harness's own plugins are checked here (fixtures and examples load too)
    const ours = new Set(manifests().map((m) => m.id))
    const own = (place) => {
      const m = place.match(/^plugins\.config\.([^.]+)\./)
      return !m || ours.has(m[1])
    }
    const byPlace = new Map()
    for (const s of shown.filter((x) => own(x.place))) {
      byPlace.set(s.place, [...(byPlace.get(s.place) || []), s])
    }
    const problems = []
    for (const o of expected()) {
      const at = byPlace.get(o.place) || []
      if (at.length !== 1) {
        problems.push(`${o.place}: shown ${at.length} times (${at.map((x) => x.where)})`)
      } else if (at[0].env !== o.env) {
        problems.push(`${o.place}: shell variable ${at[0].env}, declared ${o.env}`)
      }
      byPlace.delete(o.place)
    }
    for (const [place] of byPlace) {
      if (!place.startsWith('env.')) {
        problems.push(`${place}: shown but not declared`)
      }
    }
    assert.deepEqual(problems, [])
    // a plugin's process variables are in its section, next to its options
    for (const f of v.envFields.filter((x) => x.plugin !== 'kernel')) {
      const p = v.plugins.find((x) => x.id === f.plugin)
      assert.equal(f.section, p.section || p.id, `${f.key} in the section of ${p.id}`)
    }
  } finally {
    await b.close()
  }
})

test('the docs and examples name no variable that is not declared', () => {
  const declared = new Set(expected().map((o) => o.env))
  const files = [
    'README.md',
    ...fs.readdirSync(path.join(REPO, 'docs')).map((f) => `docs/${f}`),
    ...fs
      .readdirSync(path.join(REPO, 'plugins'))
      .map((id) => `plugins/${id}/README.md`)
      .filter((f) => fs.existsSync(path.join(REPO, f))),
    'sandbox/sandbox.env.example',
  ].filter((f) => f.endsWith('.md') || f.endsWith('.example'))
  // doc names (`SANDBOX_CONTRACT`) are not variables
  const docs = new Set(fs.readdirSync(path.join(REPO, 'docs')).map((f) => f.replace(/\.md$/, '')))
  const bad = []
  for (const f of files) {
    const text = fs.readFileSync(path.join(REPO, f), 'utf8')
    for (const m of text.matchAll(
      /\b((?:SANDBOX|AZURE|OPENAI|GEMINI|HARNESS)_[A-Z0-9_]*[A-Z0-9])\b/g,
    )) {
      const name = m[1]
      if (declared.has(name) || INTERNAL.has(name) || docs.has(name)) {
        continue
      }
      if (!bad.includes(`${name} (${f})`)) {
        bad.push(`${name} (${f})`)
      }
    }
  }
  assert.deepEqual(bad, [])
})
