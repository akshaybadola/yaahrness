/**
 * Configuration editing: typed settings from manifests, validation, plugins.enabled, options set by
 * variable name (all in the one config file), and an in-process restart through the kernel host
 * (kernel/host.ts).
 *
 * Example:
 *   REPO=$PWD node --test tests/config.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import YAML from 'yaml'
import { createHost } from '../kernel/host.ts'
import {
  applyValues,
  checkSchema,
  readEnvFile,
  setPath,
  validateField,
} from '../kernel/settings.ts'
import { tmp, REPO } from './helpers.mjs'

const FIXTURES = path.join(REPO, 'tests/fixtures/plugins')

test('settings: validation by type, dot paths, unknown keys kept, schema check', () => {
  const f = (type, extra = {}) => ({ key: 'x', type, ...extra })
  assert.deepEqual(validateField(f('integer', { min: 1 }), 0), ['x: must be ≥ 1'])
  assert.deepEqual(validateField(f('integer'), 1.5), ['x: must be a whole number'])
  assert.deepEqual(validateField(f('enum', { values: ['a'] }), 'b'), ['x: must be one of a'])
  assert.deepEqual(validateField(f('boolean'), 'yes'), ['x: must be true or false'])
  assert.deepEqual(
    validateField(
      f('list', {
        item: { type: 'object', fields: [{ key: 'path', type: 'string', required: true }] },
      }),
      [{}],
    ),
    ['x[0].path: required'],
  )
  assert.deepEqual(validateField(f('json'), { any: [1] }), [])
  const fields = [
    { key: 'limits.max', type: 'integer' },
    { key: 'name', type: 'string' },
  ]
  const r = applyValues({ keep: 1, limits: { max: 3, other: 2 } }, fields, {
    'limits.max': null,
    name: 'n',
  })
  assert.deepEqual(r.config, { keep: 1, limits: { other: 2 }, name: 'n' })
  assert.deepEqual(applyValues({}, fields, { nope: 1 }).errors, [
    'nope: not a setting of this plugin',
  ])
  const o = { a: { b: 1 } }
  setPath(o, 'a.b', undefined)
  assert.deepEqual(o, {})
  assert.deepEqual(
    checkSchema([
      { key: 'a', type: 'weird' },
      { key: 'a', type: 'enum' },
    ]),
    [
      'settings.a: unknown type "weird"',
      'settings.a: duplicate key',
      'settings.a: enum needs values',
    ],
  )
})

test('readEnvFile (the old env file, for config:migrate): quoting, comments, export', () => {
  const file = path.join(tmp(), 'harness.env')
  fs.writeFileSync(file, '# c\nA=plain-1.2\nB="has space \\"q\\""\nexport C=\nD=\'x y\'\n')
  assert.deepEqual(readEnvFile(file), { A: 'plain-1.2', B: 'has space "q"', C: '', D: 'x y' })
})

/** Start a host in a temp root with the fixture plugins and serve it over HTTP. */
async function start(config) {
  const root = tmp('root-')
  const home = path.join(root, 'harness-data')
  fs.writeFileSync(
    path.join(root, 'harness.config.yaml'),
    YAML.stringify({
      pluginDirs: [FIXTURES, path.join(REPO, 'plugins')],
      ...config,
      plugins: { trusted: [FIXTURES, path.join(REPO, 'plugins')], ...(config.plugins || {}) },
    }),
  )
  const saved = process.env.HARNESS_PLUGINS
  delete process.env.HARNESS_PLUGINS
  const host = await createHost({ root, home })
  const server = http.createServer((req, res) => {
    req.url = req.url.replace(/^\/api/, '') || '/'
    host.handler(req, res, () => {
      res.statusCode = 404
      res.end()
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}/api`
  /** Call the API with the current token. */
  const api = async (method, p, body) => {
    const token = host.auth.token
    const r = await fetch(base + p, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Harness-Token': token },
      body: body ? JSON.stringify(body) : undefined,
    })
    const text = await r.text()
    return { status: r.status, json: text ? JSON.parse(text) : null }
  }
  return {
    root,
    home,
    host,
    api,
    file: () => YAML.parse(fs.readFileSync(path.join(root, 'harness.config.yaml'), 'utf8')),
    close: async () => {
      await host.stop()
      await new Promise((r) => server.close(r))
      if (saved !== undefined) {
        process.env.HARNESS_PLUGINS = saved
      }
      delete process.env.DEMO_MODEL
      delete process.env.DEMO_API_KEY
      delete process.env.DEMO_COUNT
    },
  }
}

test('config routes: view, validate, write, enable, env, restart applies everything', async () => {
  const h = await start({ plugins: { enabled: ['user-kinds'] } })
  try {
    let v = (await h.api('GET', '/config')).json
    assert.equal(v.writable, true)
    assert.equal(v.restartable, true)
    assert.equal(v.restartNeeded, false)
    const demo = v.plugins.find((p) => p.id === 'settings-demo')
    assert.equal(demo.enabled, false)
    // the old-style settings.env entry with a path (DEMO_ENDPOINT) is read as a field
    assert.equal(demo.fields.length, 13)
    assert.deepEqual(
      demo.fields.find((f) => f.key === 'endpoint'),
      { key: 'endpoint', type: 'string', group: 'Demo', env: 'DEMO_ENDPOINT' },
    )
    assert.deepEqual(demo.schemaErrors, [])
    assert.deepEqual(
      v.envFields.filter((f) => f.plugin === 'settings-demo').map((f) => f.key),
      ['DEMO_API_KEY', 'DEMO_MODEL'],
      'process variables only: options with a place in the config are the plugin fields',
    )

    let r = await h.api('PUT', '/config/plugins/settings-demo', {
      values: { count: 99, mode: 'z' },
    })
    assert.equal(r.status, 400)
    assert.deepEqual(r.json.errors, ['count: must be ≤ 10', 'mode: must be one of a, b'])
    r = await h.api('PUT', '/config/plugins/settings-demo', {
      values: {
        count: 3,
        mode: 'b',
        'limits.max': 7,
        rules: [{ path: 'src/**', access: 'r' }],
        tags: 'x,y',
      },
    })
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.deepEqual(h.file().plugins.config['settings-demo'], {
      count: 3,
      mode: 'b',
      limits: { max: 7 },
      rules: [{ path: 'src/**', access: 'r' }],
      tags: 'x,y',
    })
    assert.equal(h.file().pluginDirs[0], FIXTURES, 'other config keys are kept')

    r = await h.api('PUT', '/config/enabled', { id: 'settings-demo', enabled: true })
    assert.deepEqual(r.json.enabled.sort(), ['settings-demo', 'user-kinds'])
    // ui-web asks for confirmation (its manifest's settings.confirmDisable), then may be disabled
    r = await h.api('PUT', '/config/enabled', { id: 'ui-web', enabled: false })
    assert.equal(r.status, 409)
    assert.match(r.json.confirm, /only the HTTP API remains/)
    r = await h.api('GET', '/config/plan?id=ui-web&enabled=false')
    assert.match(r.json.confirm, /only the HTTP API/)

    // dependencies: enabling agent-loop pulls in llm; disabling llm with cascade drops agent-loop
    r = await h.api('GET', '/config/plan?id=agent-loop&enabled=true')
    assert.deepEqual(r.json.enable, ['llm'])
    r = await h.api('PUT', '/config/enabled', { id: 'agent-loop', enabled: true, cascade: true })
    assert.deepEqual(r.json.changed.enable, ['llm'])
    assert.ok(h.file().plugins.enabled.includes('llm'))
    r = await h.api('GET', '/config/plan?id=llm&enabled=false')
    assert.deepEqual(r.json.disable, ['agent-loop'])
    r = await h.api('PUT', '/config/enabled', { id: 'llm', enabled: false, cascade: true })
    assert.deepEqual(r.json.changed.disable, ['agent-loop'])
    assert.ok(!h.file().plugins.enabled.includes('agent-loop'))
    const view = (await h.api('GET', '/config')).json
    assert.deepEqual(view.plugins.find((p) => p.id === 'agent-loop').requires, [
      { name: 'llm', range: '^1.0.0' },
    ])

    r = await h.api('PUT', '/config/env', {
      set: { DEMO_MODEL: 'gpt-x', DEMO_API_KEY: 'sk-1234567890abcd', DEMO_ENDPOINT: 'http://e' },
    })
    assert.equal(r.status, 200)
    assert.equal((await h.api('PUT', '/config/env', { set: { 'BAD-NAME': 'x' } })).status, 400)
    // every option lands in the one config file: env: for process variables, the plugin's config
    // for one with a path
    assert.deepEqual(h.file().env, { DEMO_MODEL: 'gpt-x', DEMO_API_KEY: 'sk-1234567890abcd' })
    assert.equal(h.file().plugins.config['settings-demo'].endpoint, 'http://e')
    assert.ok(!fs.existsSync(path.join(h.home, 'harness.env')), 'no env file any more')
    v = (await h.api('GET', '/config')).json
    assert.equal(v.restartNeeded, true)
    assert.equal(v.env.DEMO_API_KEY.value, '••••abcd', 'secrets are masked')
    assert.equal(v.env.DEMO_MODEL.source, 'file')
    assert.equal(v.plugins.find((p) => p.id === 'settings-demo').config.endpoint, 'http://e')
    assert.equal(fs.statSync(path.join(h.root, 'harness.config.yaml')).mode & 0o777, 0o600)

    assert.equal(
      (await h.api('GET', '/settings-demo/state')).status,
      404,
      'not loaded before restart',
    )
    const oldToken = h.host.kernel.token
    r = await h.api('POST', '/config/restart')
    assert.equal(r.status, 200)
    // the token is the host's (token file): signed-in browsers survive an in-process restart
    assert.equal(h.host.kernel.token, oldToken)
    const st = (await h.api('GET', '/settings-demo/state')).json
    assert.equal(st.config.count, 3)
    assert.equal(st.model, 'gpt-x', 'env: exported on restart')
    assert.equal(st.endpoint, 'http://e', 'a placed option read through k.env')
    v = (await h.api('GET', '/config')).json
    assert.equal(v.restartNeeded, false)
    const loaded = v.plugins.find((p) => p.id === 'settings-demo')
    assert.equal(loaded.status, 'loaded')
    assert.equal(loaded.effective.count, 3, 'effective config reported by the plugin')
    assert.equal(loaded.effective.mode, 'b')

    // removing a variable from the file takes it out of the environment on the next restart
    await h.api('PUT', '/config/env', { unset: ['DEMO_MODEL', 'DEMO_ENDPOINT'] })
    assert.equal(h.file().env.DEMO_MODEL, undefined)
    assert.equal(h.file().plugins.config['settings-demo'].endpoint, undefined)
    await h.api('POST', '/config/restart')
    assert.equal((await h.api('GET', '/settings-demo/state')).json.model, null)
    assert.equal(process.env.DEMO_MODEL, undefined)

    // the shell wins over the file: count is 3 in the file, DEMO_COUNT=5 in the shell
    process.env.DEMO_COUNT = '5'
    await h.api('POST', '/config/restart')
    assert.equal((await h.api('GET', '/settings-demo/state')).json.config.count, 5)
    v = (await h.api('GET', '/config')).json
    assert.deepEqual(v.plugins.find((p) => p.id === 'settings-demo').shell, { count: 'DEMO_COUNT' })
    assert.equal(v.plugins.find((p) => p.id === 'settings-demo').config.count, 3, 'file as saved')
  } finally {
    await h.close()
  }
})

test('live settings: apply live|sandbox without a restart; other fields still need one', async () => {
  const h = await start({ plugins: { enabled: ['settings-demo'] } })
  try {
    let r = await h.api('PUT', '/config/plugins/settings-demo', { values: { ratio: 0.5 } })
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.equal(r.json.restartNeeded, false)
    assert.equal(r.json.sandboxRestart, false)
    assert.deepEqual((await h.api('GET', '/settings-demo/state')).json.live, { ratio: 0.5 })
    assert.equal((await h.api('GET', '/config')).json.restartNeeded, false)

    r = await h.api('PUT', '/config/plugins/settings-demo', { values: { on: true } })
    assert.equal(r.json.restartNeeded, false)
    assert.equal(r.json.sandboxRestart, true)

    r = await h.api('PUT', '/config/plugins/settings-demo', { values: { ratio: 1, count: 2 } })
    assert.equal(r.json.restartNeeded, true, 'count has no apply: restart')
    assert.deepEqual((await h.api('GET', '/settings-demo/state')).json.live, {
      ratio: 0.5,
      on: true,
    })
    assert.equal((await h.api('GET', '/config')).json.restartNeeded, true)
    // no sandbox service loaded here
    assert.equal((await h.api('POST', '/config/sandbox/restart', {})).status, 404)
  } finally {
    await h.close()
  }
})

test('sandbox-podman: live config change and restartAll', async () => {
  const { boot } = await import('./helpers.mjs')
  const b = await boot({ plugins: ['sandbox-podman'], stub: true })
  try {
    await b.kernel.onConfig.get('sandbox-podman')({ memory: '4g', mountRoots: [] })
    assert.equal(b.kernel.effective.get('sandbox-podman')().memory, '4g')
    assert.equal(await b.kernel.services.get('sandbox').impl.restartAll(), 0)
  } finally {
    await b.close()
  }
})

test('sandbox-podman reports the config it runs with (env and defaults applied)', async () => {
  const { boot } = await import('./helpers.mjs')
  const b = await boot({
    plugins: ['sandbox-podman'],
    stub: true,
    config: { plugins: { config: { 'sandbox-podman': { memory: '3g' } } } },
  })
  try {
    const eff = b.kernel.effective.get('sandbox-podman')()
    assert.equal(eff.memory, '3g')
    assert.equal(eff.image, 'localhost/chat-sandbox:latest')
    assert.equal(eff.workdir, '/work')
    assert.equal(eff.podman, undefined, 'host paths are not shown')
  } finally {
    await b.close()
  }
})

test('locations: the config file chosen in the UI is used after a restart; shell wins', async () => {
  const h = await start({})
  try {
    const before = (await h.api('GET', '/config')).json
    assert.equal(before.locations.config.source, 'default')
    assert.equal(before.locations.env, undefined, 'no env file')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loc-'))
    const next = path.join(dir, 'other.yaml')
    let r = await h.api('PUT', '/config/locations', { config: next, copy: true })
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.equal(r.json.locations.config.source, 'file')
    assert.ok(fs.existsSync(next), 'copied')
    assert.equal(fs.statSync(next).mode & 0o777, 0o600)
    assert.equal((await h.api('GET', '/config')).json.restartNeeded, true)
    r = await h.api('PUT', '/config/locations', { config: path.join(dir, 'missing', 'x.yaml') })
    assert.equal(r.status, 400)
    for (const name of ['HARNESS_CONFIG', 'HARNESS_HOME', 'HARNESS_ENV_FILE', 'HARNESS_PLUGINS']) {
      r = await h.api('PUT', '/config/env', { set: { [name]: '/x' } })
      assert.equal(r.status, 400, `${name} cannot be set in the config file`)
    }
    await h.api('POST', '/config/restart', {})
    assert.equal((await h.api('GET', '/config')).json.configPath, next)
    r = await h.api('PUT', '/config/locations', { config: null })
    assert.equal(r.json.locations.config.source, 'default')
  } finally {
    await h.close()
  }
})

test('locations (K-2): browser code cannot point the kernel at a file it wrote', async () => {
  const h = await start({})
  try {
    const cfg = (await h.api('GET', '/config')).json
    // a "config" planted in the blob store (no extension) and one in a plugin data folder
    const blobs = path.join(h.home, 'blobs')
    fs.mkdirSync(blobs, { recursive: true })
    const planted = path.join(blobs, 'ab12')
    fs.writeFileSync(planted, '{"capabilities": {"undeclared": "allow"}}', { mode: 0o600 })
    let r = await h.api('PUT', '/config/locations', { config: planted })
    assert.equal(r.status, 400, JSON.stringify(r.json))
    const pdata = path.join(blobs, '..', 'plugins', 'x')
    fs.mkdirSync(pdata, { recursive: true })
    r = await h.api('PUT', '/config/locations', { config: path.join(pdata, 'c.json') })
    assert.equal(r.status, 400, JSON.stringify(r.json))
    assert.match(r.json.error.message, /data dir/)
    // an existing, well-formed file elsewhere: only by hand
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loc2-'))
    const other = path.join(dir, 'other.yaml')
    fs.writeFileSync(other, 'plugins: {}\n', { mode: 0o600 })
    r = await h.api('PUT', '/config/locations', { config: other })
    assert.equal(r.status, 403, JSON.stringify(r.json))
    // the default stays allowed
    r = await h.api('PUT', '/config/locations', { config: cfg.locations.config.default })
    assert.equal(r.status, 200, JSON.stringify(r.json))
  } finally {
    await h.close()
  }
})

test('configFileProblem: name, folder, owner and mode', async () => {
  const { configFileProblem } = await import('../kernel/configfile.ts')
  const root = fs.realpathSync(tmp('cfp-'))
  const home = path.join(root, 'data')
  fs.mkdirSync(path.join(home, 'blobs'), { recursive: true })
  assert.match(configFileProblem(path.join(home, 'blobs', 'ab'), home), /yaml/)
  assert.match(configFileProblem(path.join(home, 'blobs', 'ab.json'), home), /data dir/)
  assert.equal(configFileProblem(path.join(home, 'c.yaml'), home), null)
  assert.equal(configFileProblem(path.join(root, 'harness.config.yaml'), home), null)
  const f = path.join(root, 'w.yaml')
  fs.writeFileSync(f, '{}')
  fs.chmodSync(f, 0o666)
  assert.match(configFileProblem(f, home), /write/)
  fs.symlinkSync(f, path.join(root, 'l.yaml'))
  assert.match(configFileProblem(path.join(root, 'l.yaml'), home), /regular/)
})

test('optionStates: declared non-secret keys are not masked by name (*_MAX_OUTPUT_TOKENS)', async () => {
  const { optionStates, optionsOf } = await import('../kernel/options.ts')
  const llm = JSON.parse(fs.readFileSync(path.join(REPO, 'plugins/llm/plugin.json'), 'utf8'))
  const config = {
    plugins: {
      config: { llm: { providers: { gemini: { maxOutputTokens: 8192, key: 'abcdefghijkl' } } } },
    },
    env: { STRAY_TOKEN: 'abcdefghijkl' },
  }
  const options = optionsOf([llm])
  // a set shell variable wins over the file: hide the machine's own (a real GEMINI_API_KEY, say)
  const saved = {}
  for (const o of options) {
    if (o.name in process.env) {
      saved[o.name] = process.env[o.name]
      delete process.env[o.name]
    }
  }
  try {
    const s = optionStates(config, options)
    assert.equal(s.GEMINI_MAX_OUTPUT_TOKENS.value, '8192')
    assert.equal(s.GEMINI_API_KEY.value, '••••ijkl')
    assert.equal(s.GEMINI_API_KEY.source, 'file')
    assert.equal(s.STRAY_TOKEN.value, '••••ijkl', 'undeclared keys still masked by name')
  } finally {
    Object.assign(process.env, saved)
  }
})
