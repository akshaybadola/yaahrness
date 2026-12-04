#!/usr/bin/env node
/**
 * Convert harness.config.json to harness.config.yaml (the kernel prefers the YAML file when both
 * exist). The JSON file is kept as harness.config.json.bak.
 *
 * Example:
 *   npm run config:yaml                 # in the project root
 *   node scripts/config-to-yaml.mjs path/to/harness.config.json
 */
import fs from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'

const src = path.resolve(process.argv[2] || 'harness.config.json')
const dst = src.replace(/\.json$/i, '.yaml')
if (!fs.existsSync(src)) {
  console.error(`no ${src}`)
  process.exit(1)
}
if (fs.existsSync(dst)) {
  console.error(`${dst} exists already; not overwriting`)
  process.exit(1)
}
const data = JSON.parse(fs.readFileSync(src, 'utf8'))
const header =
  '# Harness configuration (YAML; the kernel prefers this file over harness.config.json).\n' +
  '# Settings → Config edits it in place and keeps your comments.\n'
fs.writeFileSync(dst, header + YAML.stringify(data, { lineWidth: 0 }))
fs.renameSync(src, `${src}.bak`)
console.log(`wrote ${dst}; kept the JSON as ${path.basename(src)}.bak. Restart the kernel.`)
