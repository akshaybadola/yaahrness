/**
 * Shared test helpers: boot a kernel with chosen plugins, call its HTTP API, wait for conditions.
 *
 * Example:
 *   const b = await boot({ plugins: ['llm', 'agent-loop'], stub: true })
 *   const id = newSession(b, 'demo')
 *   const { status, json } = await b.api('GET', `/sessions/${id}`)
 *   await b.close()
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { createKernel } from '../kernel/index.ts'

/** Project root. */
export const REPO = process.env.REPO || process.cwd()
/** Directory of test-only plugins. */
export const FIXTURES = path.join(REPO, 'tests/fixtures/plugins')
/** Create a temporary directory and return its path. */
export const tmp = (p = 'h-') => fs.mkdtempSync(path.join(os.tmpdir(), p))
/** Resolve after `ms` milliseconds. */
export const wait = (ms) => new Promise((r) => setTimeout(r, ms))
/**
 * Poll until `fn` returns something truthy.
 *
 * @param {() => any} fn
 * @param {number} [ms]  give up after this long
 * @param {string} [what]  description for the timeout error
 * @returns {Promise<any>} the truthy value
 */
export async function until(fn, ms = 5000, what = 'condition') {
  const t = Date.now()
  for (;;) {
    const v = await fn()
    if (v) {
      return v
    }
    if (Date.now() - t > ms) {
      throw new Error('timeout waiting for ' + what)
    }
    await wait(15)
  }
}

/**
 * Start a kernel on a temporary home with a throw-away HTTP server in front of it.
 * `plugins` = ids to enable; the real plugins/, test fixtures and examples are all discoverable.
 *
 * @param {{plugins?: string[], config?: object, env?: object, stub?: boolean,
 *   pluginDirs?: string[], home?: string}} [options]  `pluginDirs`: extra plugin folders (plugins kept
 *   in other repos); `home`: reuse a harness home (to restart a kernel on the same data)
 *   stub=true puts tests/bin/podman first on PATH (no real containers)
 * @returns {Promise<{kernel: object, home: string, stubDir: string, base: string,
 *   api: Function, stubArgv: Function, close: Function}>}
 */
export async function boot({
  plugins = [],
  config = {},
  env = {},
  stub = false,
  pluginDirs = [],
  home = tmp(),
} = {}) {
  const stubDir = tmp('stub-')
  const saved = {}
  /** Set (or delete) an environment variable, remembering the old value for close(). */
  const set = (k, v) => {
    saved[k] = process.env[k]
    if (v === undefined) {
      delete process.env[k]
    } else {
      process.env[k] = v
    }
  }
  set('HARNESS_PLUGINS', undefined)
  if (stub) {
    set('PATH', `${REPO}/tests/bin:${process.env.PATH}`)
    set('REPO', REPO)
    set('STUB_DIR', stubDir)
    set('SANDBOX_DIR', path.join(home, 'ws'))
    set('SANDBOX_NETWORK', 'none')
    set('SANDBOX_USERNS', '')
  }
  for (const [k, v] of Object.entries(env)) {
    set(k, v)
  }
  globalThis.__llm = { script: [], requests: [] }
  const kernel = await createKernel({
    root: REPO,
    home,
    pluginDirs: [
      path.join(REPO, 'plugins'),
      FIXTURES,
      path.join(REPO, 'examples/plugins'),
      ...pluginDirs,
    ],
    config: {
      ...config,
      // kernel lines on stderr in tests (stdout is the test runner's channel)
      log: { console: 'stderr', ...(config.log || {}) },
      plugins: {
        enabled: plugins,
        // test fixtures and examples run in-process like the harness's own plugins
        trusted: [path.join(REPO, 'plugins'), FIXTURES, path.join(REPO, 'examples/plugins')],
        ...(config.plugins || {}),
      },
    },
  })
  const server = http.createServer((req, res) =>
    kernel.handler(req, res, () => {
      res.statusCode = 404
      res.end('nf')
    }),
  )
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  /** Call the kernel HTTP API: resolves {status, json, text, headers}. */
  const api = async (method, p, body, { token = kernel.token, headers = {} } = {}) => {
    const r = await fetch(base + p, {
      method,
      headers: {
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...(token ? { 'x-harness-token': token } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
    })
    const text = await r.text()
    let json
    try {
      json = JSON.parse(text)
    } catch {}
    return { status: r.status, json, text, headers: r.headers }
  }
  /** fetch() with the API token header (every route but /hello and /login needs it). */
  const authFetch = (url, init = {}) =>
    fetch(url, { ...init, headers: { 'x-harness-token': kernel.token, ...(init.headers || {}) } })
  return {
    kernel,
    home,
    stubDir,
    base,
    api,
    fetch: authFetch,
    /** Every podman call made through the stub, as argv arrays. */
    stubArgv: () =>
      fs.existsSync(path.join(stubDir, 'argv.log'))
        ? fs
            .readFileSync(path.join(stubDir, 'argv.log'), 'utf8')
            .trim()
            .split('\n')
            .map((l) => JSON.parse(l))
        : [],
    /** Stop the kernel and server and restore the environment. */
    async close() {
      await kernel.stop()
      server.close()
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) {
          delete process.env[k]
        } else {
          process.env[k] = v
        }
      }
    },
  }
}
/** Create a session in a booted kernel and return its id. */
export const newSession = (b, title) => b.kernel.store.create({ title }).id
/** Events of a session (optionally one kind), along its branch. */
export const events = (b, s, kind) =>
  b.kernel.store
    .open(s)
    .readAll()
    .filter((e) => !kind || e.kind === kind)

/**
 * Replace the policy chain with one that allows every ACT call (tests that are not about approvals).
 * Clearing the chain is not enough: with no policy, ACT tools wait for a human (fail closed).
 *
 * @param {{kernel: object}} b  result of boot()
 */
export function allowAll(b) {
  b.kernel.tools.policies = [
    { id: 'test-allow-all', owner: 'test', check: () => ({ allow: 'test' }) },
  ]
}
