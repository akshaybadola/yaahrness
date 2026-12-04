/**
 * The request modal's kernel side: GET /approvals (tool calls waiting in any session, with who
 * asked), GET /access-requests (folders neither approved nor denied) and denying a folder request
 * through POST /config/mounts/:id (`plugins.deniedMounts`, asked no more, mounts nothing).
 *
 * Example:
 *   REPO=$PWD node --test tests/requests.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { execFileSync } from 'node:child_process'
import { tmp, REPO, until } from './helpers.mjs'
import { createHost } from '../kernel/host.js'

let py = true
try {
  execFileSync('python3', ['--version'], { stdio: 'ignore' })
} catch {
  py = false
}

test(
  'requests: pending tool approvals across sessions; folder requests; deny',
  { skip: !py && 'python3 missing' },
  async () => {
    const root = tmp('req-')
    const extra = tmp('extra-')
    fs.writeFileSync(
      path.join(root, 'harness.config.json'),
      JSON.stringify({
        pluginDirs: [path.join(REPO, 'tests/fixtures/plugins'), path.join(REPO, 'examples/plugins')],
        plugins: {
          enabled: ['fs-probe', 'echo-py'],
          confine: { mode: 'none' },
          config: { 'fs-probe': { extra: [extra] } },
        },
      }),
    )
    const saved = process.env.HARNESS_PLUGINS
    delete process.env.HARNESS_PLUGINS
    const host = await createHost({ root, home: path.join(root, 'harness-data') })
    const server = http.createServer((req, res) => host.handler(req, res, () => res.end()))
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const base = `http://127.0.0.1:${server.address().port}`
    /** Call the kernel API with the current token. */
    const api = async (method, p, body) => {
      const token = (await (await fetch(base + '/hello')).json()).token
      const r = await fetch(base + p, {
        method,
        headers: { 'content-type': 'application/json', 'x-harness-token': token },
        body: body ? JSON.stringify(body) : undefined,
      })
      return { status: r.status, json: await r.json() }
    }
    try {
      const k = host.kernel
      // a tool call parked on approval in a session nobody has open
      const s = k.store.create({ title: 'background' }).id
      const run = k.tools.dispatch(
        s,
        { id: 'slow1', name: 'py_slow', args: { n: 1 } },
        { actor: 'some-plugin' },
      )
      const list = await until(async () => {
        const l = (await api('GET', '/approvals')).json.approvals
        return l.length ? l : null
      })
      assert.equal(list.length, 1)
      assert.deepEqual(
        [
          list[0].session,
          list[0].call_id,
          list[0].tool,
          list[0].actor,
          list[0].title,
          list[0].tier,
        ],
        [s, 'slow1', 'py_slow', 'some-plugin', 'background', 'ACT'],
      )
      assert.ok(list[0].reason)
      assert.equal(
        (await api('POST', '/approvals/slow1', { session: s, granted: false })).status,
        200,
      )
      assert.equal((await run).denied, true)
      assert.deepEqual((await api('GET', '/approvals')).json.approvals, [])

      // folder requests: listed until decided; a denial is remembered and mounts nothing
      const reqs = (await api('GET', '/access-requests')).json.plugins
      const fp = reqs.find((p) => p.plugin === 'fs-probe')
      assert.ok(
        fp.requests.some((r) => r.path === extra && r.mode === 'ro'),
        JSON.stringify(reqs),
      )
      assert.ok(fp.where.mode)
      const d = await api('POST', '/config/mounts/fs-probe', { deny: [{ path: extra }] })
      assert.equal(d.status, 200, JSON.stringify(d.json))
      assert.ok(d.json.mounts.find((m) => m.path === extra).denied)
      const file = JSON.parse(fs.readFileSync(path.join(root, 'harness.config.json'), 'utf8'))
      assert.deepEqual(file.plugins.deniedMounts['fs-probe'], [{ path: extra, mode: 'ro' }])
      assert.equal(file.plugins.approvedMounts?.['fs-probe'], undefined)
      const after = (await api('GET', '/access-requests')).json.plugins.find(
        (p) => p.plugin === 'fs-probe',
      )
      assert.ok(!after?.requests.some((r) => r.path === extra))
      // approving later clears the denial
      await api('POST', '/config/mounts/fs-probe', { approve: [{ path: extra }] })
      const file2 = JSON.parse(fs.readFileSync(path.join(root, 'harness.config.json'), 'utf8'))
      assert.equal(file2.plugins.deniedMounts, undefined)
      assert.deepEqual(file2.plugins.approvedMounts['fs-probe'], [{ path: extra, mode: 'ro' }])
      assert.equal(
        (await api('POST', '/config/mounts/fs-probe', { deny: [{ path: '/nope' }] })).status,
        400,
      )
    } finally {
      server.close()
      await host.stop?.()
      if (saved !== undefined) {
        process.env.HARNESS_PLUGINS = saved
      }
    }
  },
)
