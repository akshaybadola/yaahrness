/**
 * Documentation tests: every plugin README mentions everything the plugin registers at runtime,
 * and the contract docs mention every k.* API, route and core event kind.
 *
 * Example:
 *   REPO=$PWD node --test tests/docs.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { boot, REPO } from './helpers.mjs'

const ALL = [
  'llm',
  'agent-loop',
  'approvals',
  'sandbox-egress',
  'sandbox-podman',
  'slots',
  'code-exec',
  'sandbox-files',
  'ui-web',
  'echo-py',
  'notify',
  'guard',
  'scheduler',
]
/** Contents of a plugin's README. */
const readme = (id) =>
  fs.readFileSync(
    path.join(REPO, id === 'echo-py' ? 'examples/plugins/echo-py' : `plugins/${id}`, 'README.md'),
    'utf8',
  )

test('every plugin README lists everything the plugin registers at runtime', async () => {
  const b = await boot({ plugins: ALL, stub: true })
  try {
    for (const id of ALL) {
      const p = b.kernel.plugins.get(id)
      assert.equal(p.status, 'loaded', `${id}: ${p.error}`)
      const md = readme(id)
      const rec = p.rec
      const items = [
        ...rec.tools,
        ...rec.provides,
        ...rec.uses,
        ...rec.policies,
        ...rec.subscribes,
        ...rec.context,
        ...rec.lifecycle,
        ...rec.userEvents,
        ...rec.routes.map((r) => r.replace(/^(GET|POST|DELETE|PUT) /, '')),
        ...rec.contributes.map((c) => c.replace(/^assets:.*/, 'assets:')),
        ...(p.manifest.permissions || []),
      ]
      for (const it of items) {
        assert.ok(md.includes(it), `plugins/${id}/README.md does not mention "${it}"`)
      }
    }
  } finally {
    await b.close()
  }
})

test('contract docs exist and mention every k.* API and every reserved route', () => {
  /** Contents of a file in docs/. */
  const doc = (n) => fs.readFileSync(path.join(REPO, 'docs', n), 'utf8')
  const c = doc('PLUGIN_CONTRACT.md')
  for (const w of [
    'k.log',
    'k.events',
    'k.tools',
    'k.policy',
    'k.context',
    'k.services',
    'k.http',
    'k.contribute',
    'k.assets',
    'k.lifecycle',
    'onStop',
    'mountRoot',
    'APPROVE',
  ]) {
    assert.ok(c.includes(w), w)
  }
  const api = doc('KERNEL_HTTP_API.md')
  for (const r of [
    '/hello',
    '/sessions',
    '/approvals',
    '/blobs',
    '/stream',
    '/contributions',
    '/assets',
  ]) {
    assert.ok(api.includes(r), r)
  }
  const proto = doc('PLUGIN_PROTOCOL.md')
  for (const m of [
    'initialize',
    'tool.call',
    'tool.cancel',
    'event',
    'shutdown',
    'log.append',
    'tools.dispatch',
    'tool.progress',
  ]) {
    assert.ok(proto.includes(m), m)
  }
  for (const f of ['EVENTS.md', 'UI_CONTRACT.md', 'SANDBOX_CONTRACT.md']) {
    assert.ok(doc(f).length > 500, f)
  }
})

test('every core event kind used by the kernel and agent-loop is documented in EVENTS.md', () => {
  const ev = fs.readFileSync(path.join(REPO, 'docs/EVENTS.md'), 'utf8')
  const src = [
    'kernel/tools.ts',
    'kernel/index.ts',
    'kernel/routes.ts',
    'plugins/agent-loop/index.ts',
  ]
    .map((f) => fs.readFileSync(path.join(REPO, f), 'utf8'))
    .join('\n')
  const kinds = new Set(
    [...src.matchAll(/(?:append|log\.append)\(\s*(?:\w+(?:\.\w+)?,\s*)?'([a-z_.]+)'/g)].map(
      (m) => m[1],
    ),
  )
  assert.ok(kinds.size >= 8)
  for (const k of kinds) {
    assert.ok(ev.includes('`' + k + '`'), `EVENTS.md is missing kind ${k}`)
  }
})
