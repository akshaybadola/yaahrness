#!/usr/bin/env node
/**
 * Print a fresh one-time login link for a running harness (signs a code with the token file; the
 * server does not need to be asked). Anyone who can read the token file can do this, nobody else.
 * Host and port are the server's: `--host`/`--port`, else the shell (HOST, PORT), else the config
 * file (server.host, server.port), else 127.0.0.1:8787.
 *
 * Example:
 *   npm run login                          # http://127.0.0.1:8787/api/login?code=...
 *   npm run login -- --port 5173 --host localhost   # the Vite dev server
 *   npm run login -- --url https://myhost:8443      # behind a proxy (ALLOWED_HOSTS)
 *   HARNESS_HOME=/data/harness npm run login
 */
import path from 'node:path'
import fs from 'node:fs'
import { createAuth, TOKEN_FILE } from '../kernel/auth.ts'
import { effective, project } from './config-lib.mjs'

const args = process.argv.slice(2)
/** Value of a `--name value` argument. */
const arg = (name) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : undefined
}
const home = path.resolve(
  arg('home') || process.env.HARNESS_HOME || path.join(process.cwd(), 'harness-data'),
)
if (!fs.existsSync(path.join(home, TOKEN_FILE))) {
  console.error(`no ${TOKEN_FILE} in ${home}: start the harness once (or pass --home <dir>)`)
  process.exit(1)
}
const p = project()
const bind = arg('host') || effective(p, 'HOST') || '127.0.0.1'
const shown = ['0.0.0.0', '::'].includes(bind) ? '127.0.0.1' : bind
const base = arg('url') || `http://${shown}:${arg('port') || effective(p, 'PORT') || 8787}`
console.log(createAuth({ home }).loginUrl(base))
