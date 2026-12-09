#!/usr/bin/env node
/**
 * Print options in effect by variable name (shell, else the config file, else the default), one
 * per line, for shell scripts (scripts/sandbox-build.sh). Secrets are refused: read them where
 * they are needed, not through a script's output.
 *
 * Example:
 *   node scripts/config-get.mjs SANDBOX_BASE_IMAGE      # docker.io/library/node:22-bookworm-slim
 *   BASE=$(node scripts/config-get.mjs SANDBOX_BASE_IMAGE)
 */
import { effective, project } from './config-lib.mjs'

const names = process.argv.slice(2)
if (!names.length) {
  console.error('usage: node scripts/config-get.mjs NAME...')
  process.exit(2)
}
const p = project()
for (const name of names) {
  const o = p.options.find((x) => x.name === name)
  if (o?.field.type === 'secret') {
    console.error(`${name} is a secret: not printed`)
    process.exit(1)
  }
  console.log(effective(p, name))
}
