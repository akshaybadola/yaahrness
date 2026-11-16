import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { createKernel } from '../kernel/index.js'

export const REPO = process.env.REPO || process.cwd()
export const FIXTURES = path.join(REPO, 'tests/fixtures/plugins')
export const tmp = (p = 'h-') => fs.mkdtempSync(path.join(os.tmpdir(), p))
export const wait = (ms) => new Promise((r) => setTimeout(r, ms))
export async function until(fn, ms = 5000, what = 'condition') {
  const t = Date.now()
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) throw new Error('timeout waiting for ' + what); await wait(15) }
}

// Kernel on a temp home. `plugins` = ids to enable; the real plugins/, tests fixtures and examples are all discoverable.
export async function boot({ plugins = [], config = {}, env = {}, stub = false } = {}) {
  const home = tmp()
  const stubDir = tmp('stub-')
  const saved = {}
  const set = (k, v) => {
    saved[k] = process.env[k];
    if (v === undefined)
      delete process.env[k];
    else process.env[k] = v;
  };
  set('HARNESS_PLUGINS', undefined)
  if (stub) {
    set('PATH', `${REPO}/tests/bin:${process.env.PATH}`); set('REPO', REPO); set('STUB_DIR', stubDir)
    set('SANDBOX_DIR', path.join(home, 'ws')); set('SANDBOX_NETWORK', 'none'); set('SANDBOX_USERNS', '')
  }
  for (const [k, v] of Object.entries(env)) set(k, v)
  globalThis.__llm = { script: [], requests: [] }
  const kernel = await createKernel({
    root: REPO, home,
    pluginDirs: [path.join(REPO, 'plugins'), FIXTURES, path.join(REPO, 'examples/plugins')],
    config: { ...config, plugins: { enabled: plugins, ...(config.plugins || {}) } },
  })
  const server = http.createServer((req, res) => kernel.handler(req, res, () => { res.statusCode = 404; res.end('nf') }))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const api = async (method, p, body, { token = kernel.token, headers = {} } = {}) => {
    const r = await fetch(base + p, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { 'x-harness-token': token } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined })
    const text = await r.text(); let json; try { json = JSON.parse(text) } catch {}
    return { status: r.status, json, text, headers: r.headers }
  }
  return {
    kernel, home, stubDir, base, api,
    stubArgv: () => (fs.existsSync(path.join(stubDir, 'argv.log')) ? fs.readFileSync(path.join(stubDir, 'argv.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []),
    async close() { await kernel.stop(); server.close(); for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v } },
  }
}
export const newSession = (b, title) => b.kernel.store.create({ title }).id
export const events = (b, s, kind) => b.kernel.store.open(s).readAll().filter((e) => !kind || e.kind === kind)
