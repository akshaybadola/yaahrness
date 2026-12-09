/**
 * YAML config files: reading, comment-preserving writes, parse errors, the default location, a
 * Settings save through the host, and the JSON → YAML conversion of `npm run config:migrate`.
 *
 * Example:
 *   REPO=$PWD node --test tests/config-yaml.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHost } from '../kernel/host.ts'
import { defaultConfigPath, readConfig, writeConfig } from '../kernel/configfile.ts'
import { tmp, FIXTURES, REPO } from './helpers.mjs'

const SAMPLE = `# top comment
plugins:
  enabled: [llm, agent-loop]   # what runs
  config:
    agent-loop:
      # compaction
      summarize:
        enabled: true
        triggerTokens: 100000  # estimated
`

test('readConfig: YAML and JSON, missing file, parse errors name file and line', () => {
  const d = tmp('cy-')
  const y = path.join(d, 'harness.config.yaml')
  fs.writeFileSync(y, SAMPLE)
  assert.deepEqual(readConfig(y, {}).plugins.config['agent-loop'].summarize, {
    enabled: true,
    triggerTokens: 100000,
  })
  assert.deepEqual(readConfig(path.join(d, 'nope.yaml'), { x: 1 }), { x: 1 })
  fs.writeFileSync(y, 'plugins:\n  enabled: [llm\n')
  assert.throws(() => readConfig(y, {}), /harness\.config\.yaml: .*line/i)
  fs.writeFileSync(y, '- a\n- b\n')
  assert.throws(() => readConfig(y, {}), /top level must be a mapping/)
  const j = path.join(d, 'c.json')
  fs.writeFileSync(j, '{"a": 1,}')
  assert.throws(() => readConfig(j, {}), /c\.json/)
})

test('writeConfig keeps comments and unchanged layout; defaultConfigPath prefers YAML', () => {
  const d = tmp('cy-')
  const y = path.join(d, 'harness.config.yaml')
  assert.equal(defaultConfigPath(d), y, 'a new project gets YAML')
  fs.writeFileSync(path.join(d, 'harness.config.json'), '{}')
  assert.equal(defaultConfigPath(d), path.join(d, 'harness.config.json'), 'an existing JSON')
  fs.writeFileSync(y, SAMPLE)
  assert.equal(defaultConfigPath(d), y, 'YAML wins')
  const data = readConfig(y, {})
  data.plugins.config['agent-loop'].summarize.triggerTokens = 60000
  data.plugins.config['agent-loop'].dynamicTools = { enabled: true }
  data.plugins.config.trainer = { repo_dir: '/src/yatrainer' }
  writeConfig(y, data)
  const text = fs.readFileSync(y, 'utf8')
  for (const c of ['# top comment', '# what runs', '# compaction', '# estimated']) {
    assert.ok(text.includes(c), `kept ${c}:\n${text}`)
  }
  assert.match(text, /enabled: \[ llm, agent-loop \]|enabled: \[llm, agent-loop\]/)
  assert.deepEqual(readConfig(y, {}), data)
  delete data.plugins.config.trainer
  writeConfig(y, data)
  assert.ok(!fs.readFileSync(y, 'utf8').includes('trainer'))
})

test('a Settings save through the host edits the YAML file in place', async () => {
  const root = tmp('root-')
  const home = path.join(root, 'harness-data')
  const y = path.join(root, 'harness.config.yaml')
  const dirs = [FIXTURES, path.join(REPO, 'plugins')]
  fs.writeFileSync(
    y,
    '# my harness\n' +
      YAML_DIRS(dirs) +
      'plugins:\n  trusted:\n' +
      dirs.map((x) => `    - ${x}\n`).join('') +
      '  config:\n    settings-demo:\n      count: 1   # keep me\n',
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
  try {
    const token = host.auth.token
    const r = await fetch(base + '/config/plugins/settings-demo', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Harness-Token': token },
      body: JSON.stringify({ values: { count: 3, mode: 'b' } }),
    })
    assert.equal(r.status, 200, await r.text())
    const text = fs.readFileSync(y, 'utf8')
    assert.ok(text.startsWith('# my harness'), text)
    assert.deepEqual(readConfig(y, {}).plugins.config['settings-demo'], { count: 3, mode: 'b' })
    assert.ok(!fs.existsSync(path.join(root, 'harness.config.json')))
  } finally {
    await host.stop()
    await new Promise((r) => server.close(r))
    if (saved !== undefined) {
      process.env.HARNESS_PLUGINS = saved
    }
  }
})

/** pluginDirs as YAML. */
function YAML_DIRS(dirs) {
  return 'pluginDirs:\n' + dirs.map((x) => `  - ${x}\n`).join('')
}

test('npm run config:migrate converts a JSON config to YAML and keeps it as .migrated', () => {
  const d = tmp('cy-')
  const j = path.join(d, 'harness.config.json')
  const data = { plugins: { enabled: ['llm'], config: { x: { a: [1, 2] } } } }
  fs.writeFileSync(j, JSON.stringify(data))
  fs.symlinkSync(path.join(REPO, 'plugins'), path.join(d, 'plugins'))
  const out = execFileSync(process.execPath, [path.join(REPO, 'scripts/config-migrate.mjs')], {
    cwd: d,
    env: { ...process.env, HARNESS_HOME: path.join(d, 'harness-data'), HARNESS_CONFIG: '' },
  }).toString()
  assert.match(out, /writing .*harness\.config\.yaml/)
  const y = path.join(d, 'harness.config.yaml')
  assert.deepEqual(readConfig(y, {}), data)
  assert.equal(fs.statSync(y).mode & 0o777, 0o600)
  assert.ok(fs.existsSync(j + '.migrated') && !fs.existsSync(j))
  assert.equal(defaultConfigPath(d), y)
})
