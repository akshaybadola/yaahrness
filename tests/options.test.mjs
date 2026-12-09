/**
 * One config file for every setting (kernel/options.ts): each option has one place in
 * harness.config.yaml and a shell variable that overrides it (default < file < shell); the file's
 * `env:` section is exported; secrets are masked in GET /config and survive a save of the masked
 * view; old files are reported and migrated by `npm run config:migrate`; the generated example
 * lists every option.
 *
 * Example:
 *   REPO=$PWD node --test tests/options.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import YAML from 'yaml'
import {
  applyConfigEnv,
  maskSecrets,
  optionsOf,
  parseShell,
  shellValue,
  unmaskSecrets,
  withShell,
} from '../kernel/options.ts'
import { legacyFiles } from '../kernel/host.ts'
import { tightenMode } from '../kernel/configfile.ts'
import { validateField } from '../kernel/settings.ts'
import { boot, tmp, REPO } from './helpers.mjs'

/** A harness plugin's manifest. */
const manifest = (id) =>
  JSON.parse(fs.readFileSync(path.join(REPO, 'plugins', id, 'plugin.json'), 'utf8'))

test('parseShell: numbers, booleans, lists, JSON, envScale, validation', () => {
  assert.deepEqual(parseShell({ key: 'n', type: 'integer' }, '64'), { value: 64 })
  assert.deepEqual(parseShell({ key: 'n', type: 'integer', envScale: 60000 }, '2'), {
    value: 120000,
  })
  assert.match(parseShell({ key: 'n', type: 'integer' }, 'x').error, /not a number/)
  assert.deepEqual(parseShell({ key: 'b', type: 'boolean' }, '0'), { value: false })
  assert.deepEqual(parseShell({ key: 'b', type: 'boolean' }, 'yes'), { value: true })
  assert.match(parseShell({ key: 'b', type: 'boolean' }, 'maybe').error, /not a boolean/)
  assert.deepEqual(parseShell({ key: 'l', type: 'list' }, '--a  --b'), { value: ['--a', '--b'] })
  assert.deepEqual(parseShell({ key: 'l', type: 'list' }, '["-v", "a b"]'), {
    value: ['-v', 'a b'],
  })
  assert.deepEqual(parseShell({ key: 'j', type: 'json' }, '{"a":1}'), { value: { a: 1 } })
  assert.match(parseShell({ key: 'e', type: 'enum', values: ['a'] }, 'b').error, /one of a/)
  assert.deepEqual(parseShell({ key: 's', type: 'string' }, 'x y'), { value: 'x y' })
})

test('withShell: a set shell variable overrides the file; empty or bad ones do not', () => {
  const m = manifest('sandbox-podman')
  const saved = { ...process.env }
  try {
    process.env.SANDBOX_MEMORY = '8g'
    process.env.SANDBOX_IDLE_MIN = '5'
    process.env.SANDBOX_PIDS = 'lots'
    process.env.SANDBOX_TMPFS = ''
    process.env.SANDBOX_TRACK_FILES = '0'
    const r = withShell(m, { memory: '4g', tmpfs: '/tmp:rw', pids: 100 })
    assert.equal(r.config.memory, '8g', 'shell wins')
    assert.equal(r.config.idleMs, 300000, 'minutes scaled to ms')
    assert.equal(r.config.pids, 100, 'a bad shell value is ignored')
    assert.equal(r.config.tmpfs, '/tmp:rw', 'an empty shell value counts as unset')
    assert.equal(r.config.trackFiles, false, 'a settings.env entry with a path')
    assert.deepEqual(r.overridden, {
      memory: 'SANDBOX_MEMORY',
      idleMs: 'SANDBOX_IDLE_MIN',
      trackFiles: 'SANDBOX_TRACK_FILES',
    })
    assert.match(r.errors.join(), /SANDBOX_PIDS: .*not a number/)
  } finally {
    for (const k of ['SANDBOX_MEMORY', 'SANDBOX_IDLE_MIN', 'SANDBOX_PIDS', 'SANDBOX_TMPFS']) {
      delete process.env[k]
    }
    delete process.env.SANDBOX_TRACK_FILES
    Object.assign(process.env, saved)
  }
})

test('applyConfigEnv: env: and kernel options exported, the shell kept, stale ones removed', () => {
  const options = optionsOf([
    manifest('llm'),
    { id: 't', settings: { env: [{ key: 'OPT_TEST_PROC', type: 'string' }] } },
  ])
  const warned = []
  const savedPort = process.env.PORT
  delete process.env.PORT
  process.env.OPT_TEST_SHELL = 'from-shell'
  try {
    applyConfigEnv(
      {
        server: { port: 9123, allowedHosts: ['a:1', 'b:2'] },
        env: { OPT_TEST_A: 'a', OPT_TEST_SHELL: 'from-file', OPT_TEST_PROC: 'p' },
      },
      options,
      (l) => warned.push(l),
    )
    assert.equal(process.env.PORT, '9123')
    assert.equal(process.env.ALLOWED_HOSTS, 'a:1,b:2', 'lists joined with commas')
    assert.equal(process.env.OPT_TEST_A, 'a')
    assert.equal(process.env.OPT_TEST_SHELL, 'from-shell', 'the shell wins')
    assert.equal(process.env.OPT_TEST_PROC, 'p', 'a declared process variable (no path)')
    assert.equal(shellValue('OPT_TEST_A'), undefined, 'exported from the file: not "the shell"')
    // a restart with a smaller file: what the file no longer says leaves the environment
    applyConfigEnv({ env: {} }, options)
    assert.equal(process.env.OPT_TEST_A, undefined)
    assert.equal(process.env.PORT, undefined)
    assert.equal(process.env.OPT_TEST_SHELL, 'from-shell')
    assert.deepEqual(warned, [])
  } finally {
    applyConfigEnv({}, [])
    delete process.env.OPT_TEST_SHELL
    if (savedPort !== undefined) {
      process.env.PORT = savedPort
    }
  }
})

test('maskSecrets / unmaskSecrets: the masked view saved back keeps the real key', () => {
  const m = manifest('llm')
  const config = { providers: { azure: { key: 'sk-abcdefghijkl', model: 'gpt-x' } } }
  const shown = maskSecrets(m, config)
  assert.equal(shown.providers.azure.key, '••••ijkl')
  assert.equal(shown.providers.azure.model, 'gpt-x')
  assert.equal(config.providers.azure.key, 'sk-abcdefghijkl', 'the original is untouched')
  const back = unmaskSecrets(m, config, { ...shown, retries: 3 })
  assert.equal(back.providers.azure.key, 'sk-abcdefghijkl')
  assert.equal(back.retries, 3)
  const changed = unmaskSecrets(m, config, { providers: { azure: { key: 'sk-new' } } })
  assert.equal(changed.providers.azure.key, 'sk-new', 'a new key is taken as typed')
})

test('llm: provider settings come from the config file, the shell on top; GET /config masks them', async () => {
  const b = await boot({
    plugins: ['llm'],
    env: { OPENAI_API_ENDPOINT: undefined, OPENAI_API_KEY: undefined, OPENAI_API_MODEL: 'm-shell' },
    config: {
      plugins: {
        config: {
          llm: {
            probeProps: false,
            providers: {
              openai: { endpoint: 'http://127.0.0.1:9/v1', key: 'k-123456789', model: 'm-file' },
            },
          },
        },
      },
    },
  })
  b.kernel.configPath = path.join(tmp(), 'harness.config.yaml')
  fs.writeFileSync(b.kernel.configPath, YAML.stringify(b.kernel.config))
  try {
    const st = (await b.api('GET', '/llm/config')).json
    assert.equal(st.openai.ok, true, JSON.stringify(st.openai))
    assert.equal(st.openai.model, 'm-shell', 'the shell wins over the file')
    assert.equal(JSON.stringify(st).includes('k-123456789'), false)
    const v = (await b.api('GET', '/config')).json
    const card = v.plugins.find((p) => p.id === 'llm')
    assert.equal(card.config.providers.openai.key, '••••6789')
    assert.equal(JSON.stringify(card.effective).includes('k-123456789'), false)
    assert.equal(v.env.OPENAI_API_KEY.value, '••••6789')
    assert.equal(v.env.OPENAI_API_MODEL.source, 'shell')
    // saving the masked "Edit as JSON" view keeps the key
    const r = await b.api('PUT', '/config/plugins/llm', { config: { ...card.config, retries: 4 } })
    assert.equal(r.status, 200, JSON.stringify(r.json))
    const file = YAML.parse(fs.readFileSync(b.kernel.configPath, 'utf8'))
    assert.equal(file.plugins.config.llm.providers.openai.key, 'k-123456789')
    assert.equal(file.plugins.config.llm.retries, 4)
  } finally {
    await b.close()
  }
})

test('host: the config file is made private; old env files and JSON configs are reported', () => {
  const root = tmp('opt-')
  const home = path.join(root, 'harness-data')
  fs.mkdirSync(home)
  const json = path.join(root, 'harness.config.json')
  fs.writeFileSync(json, '{}', { mode: 0o644 })
  fs.chmodSync(json, 0o644)
  const warned = []
  assert.equal(
    tightenMode(json, (l) => warned.push(l)),
    true,
  )
  assert.equal(fs.statSync(json).mode & 0o777, 0o600)
  assert.match(warned[0], /mode set to 600/)
  assert.equal(tightenMode(json), false, 'already private')
  fs.writeFileSync(path.join(home, 'harness.env'), 'A=1\n')
  fs.writeFileSync(path.join(home, 'sandbox.env'), 'B=2\n')
  const legacy = legacyFiles(home, json).map((l) => l.message)
  assert.equal(legacy.length, 3)
  assert.match(legacy[0], /harness\.env is no longer read: run `npm run config:migrate`/)
  assert.match(legacy[1], /sandbox\.env is no longer read/)
  assert.match(legacy[2], /JSON config files are deprecated/)
})

test('npm run config:migrate: env file, JSON and sandbox.env into one private YAML', () => {
  const root = tmp('mig-')
  const home = path.join(root, 'harness-data')
  fs.mkdirSync(home)
  fs.symlinkSync(path.join(REPO, 'plugins'), path.join(root, 'plugins'))
  fs.writeFileSync(
    path.join(root, 'harness.config.json'),
    JSON.stringify({ plugins: { config: { 'sandbox-podman': { memory: '4g' } } } }),
  )
  fs.writeFileSync(
    path.join(home, 'harness.env'),
    [
      'PORT=8800',
      'AZURE_API_KEY=supersecret-1234',
      'AZURE_API_MODELS=gpt-a,gpt-b',
      'SANDBOX_MEMORY=8g',
      'SANDBOX_IDLE_MIN=10',
      'TELEGRAM_BOT_TOKEN=abc',
      'HARNESS_HOME=/x',
      'MY_VAR="has space"',
    ].join('\n') + '\n',
  )
  fs.writeFileSync(path.join(home, 'sandbox.env'), 'HOME=/home/agent\n')
  const env = { ...process.env, HARNESS_HOME: home, HARNESS_CONFIG: '', HARNESS_ENV_FILE: '' }
  const run = (...args) =>
    execFileSync(process.execPath, [path.join(REPO, 'scripts/config-migrate.mjs'), ...args], {
      cwd: root,
      env,
    }).toString()
  const dry = run('--dry-run')
  assert.match(dry, /would write/)
  assert.doesNotMatch(dry, /supersecret/, 'secret values are never printed')
  assert.ok(fs.existsSync(path.join(home, 'harness.env')), 'a dry run changes nothing')
  const out = run()
  assert.match(out, /kept {2}plugins\.config\.sandbox-podman\.memory .* differs/)
  assert.match(out, /skipped HARNESS_HOME: read from the shell only/)
  const y = path.join(root, 'harness.config.yaml')
  const c = YAML.parse(fs.readFileSync(y, 'utf8'))
  assert.equal(c.server.port, 8800)
  assert.equal(c.plugins.config.llm.providers.azure.key, 'supersecret-1234')
  assert.deepEqual(c.plugins.config.llm.providers.azure.models, ['gpt-a', 'gpt-b'])
  assert.equal(
    c.plugins.config['sandbox-podman'].memory,
    '4g',
    'the config file value was in effect',
  )
  assert.equal(c.plugins.config['sandbox-podman'].idleMs, 600000)
  assert.deepEqual(c.plugins.config['sandbox-podman'].env, { HOME: '/home/agent' })
  assert.deepEqual(c.env, { TELEGRAM_BOT_TOKEN: 'abc', MY_VAR: 'has space' })
  assert.equal(fs.statSync(y).mode & 0o777, 0o600)
  for (const f of ['harness.config.json', 'harness-data/harness.env', 'harness-data/sandbox.env']) {
    assert.ok(fs.existsSync(path.join(root, `${f}.migrated`)), f)
    assert.ok(!fs.existsSync(path.join(root, f)), f)
  }
  assert.match(run(), /nothing to migrate/)
})

test('harness.config.example.yaml is current and every option in it is valid when uncommented', () => {
  execFileSync(process.execPath, [path.join(REPO, 'scripts/config-example.mjs'), '--check'])
  const text = fs.readFileSync(path.join(REPO, 'harness.config.example.yaml'), 'utf8')
  const active = text
    .split('\n')
    .map((l) => (l.startsWith('# ') ? l.slice(2) : l))
    .join('\n')
  const doc = YAML.parseDocument(active)
  assert.deepEqual(doc.errors, [])
  const c = doc.toJS()
  const llm = manifest('llm')
  const options = optionsOf([llm, manifest('sandbox-podman')])
  for (const o of options.filter((x) => !x.shellOnly)) {
    const v = o.path.reduce((x, k) => x?.[k], c)
    const field =
      o.field.type === 'csv' && Array.isArray(v) ? { ...o.field, type: 'list' } : o.field
    assert.deepEqual(validateField(field, v), [], o.name)
  }
  assert.ok(text.includes('#           key: ""'), 'provider keys are listed (empty)')
  assert.match(text, /\(shell: SANDBOX_MEMORY\)/)
})
