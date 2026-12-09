#!/usr/bin/env node
// Type-check ratchet for the trusted computing base (tsconfig.tcb.json).
// Fails when any file has more errors than in tsc-baseline.json, or a file at 0 regresses.
//   npm run typecheck:tcb            check
//   npm run typecheck:tcb -- --update  write the new (lower) counts after fixing errors
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
const baselineFile = path.join(root, 'tsc-baseline.json')
const r = spawnSync(process.execPath, [path.join(root, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.tcb.json', '--pretty', 'false'], { cwd: root, encoding: 'utf8' })
if (r.error) {
  console.error(`tsc did not run (${r.error.message}); npm install first`)
  process.exit(2)
}
const counts = {}
for (const line of r.stdout.split('\n')) {
  const m = /^(.+?)\(\d+,\d+\): error TS\d+/.exec(line)
  if (m) counts[m[1]] = (counts[m[1]] || 0) + 1
}
const total = Object.values(counts).reduce((a, b) => a + b, 0)
if (process.argv.includes('--update')) {
  fs.writeFileSync(baselineFile, JSON.stringify(Object.fromEntries(Object.entries(counts).sort()), null, 1) + '\n')
  console.log(`baseline written: ${total} errors in ${Object.keys(counts).length} files`)
  process.exit(0)
}
const base = fs.existsSync(baselineFile) ? JSON.parse(fs.readFileSync(baselineFile, 'utf8')) : {}
const worse = Object.entries(counts).filter(([f, n]) => n > (base[f] ?? 0))
const better = Object.entries(base).filter(([f, n]) => (counts[f] ?? 0) < n)
for (const [f, n] of worse) console.error(`MORE errors: ${f} ${base[f] ?? 0} -> ${n}`)
if (worse.length) {
  console.error(r.stdout.split('\n').filter((l) => worse.some(([f]) => l.startsWith(f + '('))).join('\n'))
  process.exit(1)
}
console.log(`tcb typecheck: ${total} errors (baseline ${Object.values(base).reduce((a, b) => a + b, 0)})`)
if (better.length) console.log(`fewer errors in ${better.map(([f]) => f).join(', ')}: run with --update`)
