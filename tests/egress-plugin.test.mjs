/**
 * Tests for the sandbox-egress plugin wired to sandbox-podman (using the podman stub): container
 * flags, the per-session socket, the forwarder, the APPROVE-tier allowlist tool and domain checks.
 *
 * Example:
 *   REPO=$PWD node --test tests/egress-plugin.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { boot, newSession, events, until } from './helpers.mjs'

const P = ['sandbox-egress', 'sandbox-podman', 'code-exec', 'approvals']
/** Dispatch a tool call through the kernel as the agent would. */
const dispatch = (b, s, name, args, id) => b.kernel.tools.dispatch(s, { id, name, args }, {})

test('egress plugin: sandbox runs with --network=none, a per-session socket and an in-container forwarder', async () => {
  const b = await boot({ plugins: P, stub: true, env: { SANDBOX_NETWORK: 'auto' } })
  try {
    const s = newSession(b)
    b.kernel.tools.policies = []
    const r = await dispatch(b, s, 'bash', { command: 'env | grep -i proxy' }, 'e1')
    assert.ok(r.ok, r.content)
    assert.match(r.content, /HTTPS_PROXY=http:\/\/127\.0\.0\.1:3128/)

    const calls = b.stubArgv()
    const run = calls.find((a) => a[0] === 'run' && a.some((x) => x.startsWith('--name=chatsbx-')))
    const line = run.join(' ')
    assert.match(line, /--network=none/)
    assert.match(line, /--volume=[^ ]+:\/run\/egress:ro/)
    assert.match(line, /--volume=[^ ]+forwarder:\/opt\/egress-forwarder:ro/)
    assert.ok(!calls.some((a) => a[0] === 'network'), 'no podman networks are created')
    assert.ok(!calls.some((a) => a.includes('--name=chatsbx-egress')), 'no proxy container')

    const detached = calls.find((a) => a[0] === 'exec' && a.includes('-d'))
    assert.ok(detached.join(' ').includes('forward.py'), 'forwarder started with exec -d')
    assert.ok(
      calls.some((a) => a[0] === 'exec' && a.includes('--check')),
      'readiness probed',
    )

    const eg = b.kernel.services.get('egress').impl
    const net = await eg.network(s)
    assert.equal(net.network, 'none')
    assert.ok(fs.existsSync(path.join(net.args[0].slice(9).split(':')[0], 'egress.sock')))
  } finally {
    await b.close()
  }
})

test('egress_allow is APPROVE tier: pauses even in auto mode; deny leaves list unchanged; approve adds', async () => {
  const b = await boot({ plugins: P, stub: true })
  try {
    const s = newSession(b)
    const eg = b.kernel.services.get('egress').impl
    assert.deepEqual(eg.list().sort(), ['files.pythonhosted.org', 'pypi.org', 'registry.npmjs.org'])
    const p = dispatch(b, s, 'egress_allow', { domain: 'huggingface.co', reason: 'models' }, 'g1')
    await until(() => b.kernel.tools.pending.has(`${s}:g1`), 2000)
    b.kernel.tools.resolveApproval(s, 'g1', { granted: false, by: 'user', reason: 'no' })
    assert.equal((await p).denied, true)
    assert.ok(!eg.list().includes('huggingface.co'))
    const p2 = dispatch(
      b,
      s,
      'egress_allow',
      { domain: 'https://HuggingFace.co/some/path', reason: 'models' },
      'g2',
    )
    await until(() => b.kernel.tools.pending.has(`${s}:g2`), 2000)
    b.kernel.tools.resolveApproval(s, 'g2', { granted: true, by: 'user' })
    assert.ok((await p2).ok)
    assert.ok(eg.isAllowed('huggingface.co'))
    assert.ok(!eg.isAllowed('www.huggingface.co'))
    assert.match(
      fs.readFileSync(path.join(b.home, 'plugins/sandbox-egress/allow.txt'), 'utf8'),
      /huggingface\.co/,
    )
  } finally {
    await b.close()
  }
})

test('egress_allow rejects IPs, bare TLD wildcards, junk; wildcard subdomain matching', async () => {
  const b = await boot({ plugins: P, stub: true })
  try {
    const eg = b.kernel.services.get('egress').impl
    for (const bad of [
      '127.0.0.1',
      '10.0.0.1',
      '*.com',
      'localhost',
      'a b.com',
      '',
      'x..com',
      '[::1]',
    ]) {
      assert.throws(() => eg.add(bad), bad)
    }
    eg.add('*.githubusercontent.com')
    assert.ok(eg.isAllowed('raw.githubusercontent.com'))
    assert.ok(!eg.isAllowed('githubusercontent.com'))
    assert.ok(!eg.isAllowed('evilgithubusercontent.com'))
  } finally {
    await b.close()
  }
})

test('egress: the agent is told which domains are open and how to ask for more', async () => {
  const b = await boot({ plugins: P, stub: true })
  try {
    const txt = b.kernel
      .collectContext('x')
      .map((c) => c.text)
      .join('\n')
    assert.match(txt, /pypi\.org/)
    assert.match(txt, /egress_allow/)
  } finally {
    await b.close()
  }
})
