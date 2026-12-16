#!/usr/bin/env node
/**
 * Check a config file for keys the harness does not know. The kernel ignores unknown keys, so a
 * typo (`rootz:` for `roots:`) silently does nothing; this names it. The known keys are the
 * options in harness.config.example.yaml (generated from kernel/settings.ts and the plugin
 * manifests by `npm run config:example`). Free-form maps (env, runtime, grants, approvedMounts,
 * llm instances) are not checked inside.
 *
 * Example:
 *   npm run config:check                          # harness.config.yaml (or $HARNESS_CONFIG)
 *   npm run config:check -- examples/configs/coding-agent.yaml
 *   # harness.config.yaml: unknown key plugins.config.sandbox-git.rootz (did you mean roots?)
 */
import fs from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'

const root = path.resolve(import.meta.dirname, '..')
const FREE = /(^|\.)(env|runtime|grants|approvedMounts|instances)$/

/** Every option path in the example config: lines like `#   key:` under their parents. */
function knownPaths() {
  const known = new Set()
  let stack = []
  for (const line of fs
    .readFileSync(path.join(root, 'harness.config.example.yaml'), 'utf8')
    .split('\n')) {
    if (line.startsWith('##')) continue
    const m = /^# ( *)([A-Za-z][\w-]*):/.exec(line)
    if (!m) continue
    stack = [...stack.slice(0, m[1].length / 2), m[2]]
    known.add(stack.join('.'))
  }
  return known
}

/** Key paths of a parsed config, not descending into free-form maps or lists. */
function* paths(obj, pre = '') {
  for (const [k, v] of Object.entries(obj ?? {})) {
    const p = pre ? `${pre}.${k}` : k
    yield p
    if (v && typeof v === 'object' && !Array.isArray(v) && !FREE.test(p)) yield* paths(v, p)
  }
}

/** The known sibling closest to `p` by edit distance, if it is close. */
function suggest(p, known) {
  const parent = p.slice(0, p.lastIndexOf('.') + 1)
  const name = p.slice(parent.length)
  let best = null
  for (const k of known) {
    if (!k.startsWith(parent) || k.slice(parent.length).includes('.')) continue
    const d = distance(name, k.slice(parent.length))
    if (d <= 2 && (!best || d < best.d)) best = { k: k.slice(parent.length), d }
  }
  return best?.k
}

/** Levenshtein distance. */
function distance(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]
    row[0] = i
    for (let j = 1; j <= b.length; j++) {
      const cur = row[j]
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1))
      prev = cur
    }
  }
  return row[b.length]
}

const files = process.argv.slice(2)
if (!files.length) files.push(process.env.HARNESS_CONFIG || path.join(root, 'harness.config.yaml'))
const known = knownPaths()
let bad = 0
for (const f of files) {
  const text = fs.readFileSync(f, 'utf8')
  const cfg = f.endsWith('.json') ? JSON.parse(text) : YAML.parse(text)
  for (const p of paths(cfg)) {
    if (known.has(p)) continue
    const s = suggest(p, known)
    console.log(`${f}: unknown key ${p}${s ? ` (did you mean ${s}?)` : ''}`)
    bad++
  }
}
if (!bad) console.log(`${files.join(', ')}: every key is a known option`)
process.exit(bad ? 1 : 0)
