/**
 * Log levels of plugin discovery and loading, and where lines go: info/warn/error to the console
 * (stdout by default) and harness.log; debug only to kernel.log. A folder in a plugin dir that is
 * not a plugin is a warning (with a hint when its plugins sit one level down), a broken manifest
 * or an enabled plugin that does not exist is an error, and each loaded plugin is an info line.
 *
 * Example:
 *   REPO=$PWD node --test tests/logging.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createLogger } from '../kernel/logger.js'
import { discover } from '../kernel/plugins.ts'
import { boot, tmp } from './helpers.mjs'

/** A logger that records (level, text) pairs instead of writing anywhere. */
function recorder() {
  const lines = []
  const at =
    (level) =>
    (...a) =>
      lines.push([level, a.map(String).join(' ')])
  return { lines, debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') }
}

test('discover: non-plugin folders warn, with a hint for plugins one level down', () => {
  const dir = tmp('pdirs-')
  // a repo whose plugins live in <repo>/plugins (the messaging layout)
  fs.mkdirSync(path.join(dir, 'messaging', 'plugins', 'telegram'), { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'messaging', 'plugins', 'telegram', 'plugin.json'),
    JSON.stringify({ id: 'telegram', version: '1.0.0' }),
  )
  fs.mkdirSync(path.join(dir, 'empty'))
  fs.mkdirSync(path.join(dir, 'node_modules'))
  fs.mkdirSync(path.join(dir, '.git'))
  fs.mkdirSync(path.join(dir, 'broken'))
  fs.writeFileSync(path.join(dir, 'broken', 'plugin.json'), '{ not json')
  fs.mkdirSync(path.join(dir, 'ok'))
  fs.writeFileSync(path.join(dir, 'ok', 'plugin.json'), JSON.stringify({ id: 'ok' }))
  fs.symlinkSync(path.join(dir, 'ok'), path.join(dir, 'link'))
  const log = recorder()
  const found = discover([dir, path.join(dir, 'missing')], log)
  assert.ok(found.has('ok'))
  const of = (level) => log.lines.filter(([l]) => l === level).map(([, t]) => t)
  const warns = of('warn')
  assert.ok(
    warns.some((t) =>
      t.includes(
        `${path.join(dir, 'messaging')} has no plugin.json; it has plugins in ${path.join(dir, 'messaging', 'plugins')}`,
      ),
    ),
    warns.join('\n'),
  )
  assert.ok(warns.some((t) => t.includes(`${path.join(dir, 'empty')} has no plugin.json`)))
  assert.ok(warns.some((t) => t.includes('is a symlink')))
  assert.ok(warns.some((t) => t.includes(`cannot read ${path.join(dir, 'missing')}`)))
  assert.ok(!warns.some((t) => /node_modules|\.git/.test(t)), 'tooling folders are ignored')
  assert.ok(of('error').some((t) => t.startsWith('broken plugin manifest')))
  assert.ok(!of('debug').some((t) => /not a plugin|unreadable/.test(t)), 'nothing left at debug')
})

test('loading: enabled-but-missing is an error, loaded plugins are info, summary line', async () => {
  const b = await boot({
    plugins: ['settings-demo', 'no-such-plugin'],
    config: { log: { console: false } },
  })
  try {
    const ring = b.kernel.logger.ring
    const find = (level, re) => ring.find((r) => r.level === level && re.test(r.text))
    assert.ok(find('error', /enabled plugin "no-such-plugin" not found in any plugin dir/))
    assert.ok(find('info', /^plugin "settings-demo"( \S+)? loaded/))
    assert.ok(find('info', /^kernel \S+ started in \d+ ms: \d+ plugins loaded; logs in /))
    // debug detail stays out of the normal sinks
    assert.ok(!ring.some((r) => r.level === 'debug'))
    const kernelLog = fs.readFileSync(b.kernel.logger.kernelFile, 'utf8')
    assert.match(kernelLog, /DEBUG \[kernel\] scanning plugin dir/)
    const harnessLog = fs.readFileSync(b.kernel.logger.file, 'utf8')
    assert.match(harnessLog, /ERROR \[kernel\] enabled plugin "no-such-plugin"/)
    assert.doesNotMatch(harnessLog, /DEBUG/)
  } finally {
    await b.close()
  }
})

test('logger: info, warn and error go to stdout by default; stderr or off on request', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'log-'))
  const seen = { stdout: '', stderr: '' }
  const orig = { stdout: process.stdout.write, stderr: process.stderr.write }
  for (const s of ['stdout', 'stderr']) {
    process[s].write = (chunk) => ((seen[s] += chunk), true)
  }
  try {
    const out = createLogger({ dir }).scope('x')
    out.debug('d1')
    out.info('i1')
    out.warn('w1')
    out.error('e1')
    createLogger({ dir, console: 'stderr' }).scope('x').warn('w2')
    createLogger({ dir, console: false }).scope('x').error('e3')
    createLogger({ dir, stderr: false }).scope('x').error('e4')
  } finally {
    process.stdout.write = orig.stdout
    process.stderr.write = orig.stderr
  }
  assert.match(seen.stdout, /INFO {2}\[x\] i1/)
  assert.match(seen.stdout, /WARN {2}\[x\] w1/)
  assert.match(seen.stdout, /ERROR \[x\] e1/)
  assert.doesNotMatch(seen.stdout, /d1|w2|e3|e4/)
  assert.match(seen.stderr, /WARN {2}\[x\] w2/)
  assert.doesNotMatch(seen.stderr, /e3|e4/)
  const file = fs.readFileSync(path.join(dir, 'harness.log'), 'utf8')
  assert.match(file, /i1[\s\S]*w1[\s\S]*e1/)
  assert.doesNotMatch(file, /d1/)
})
