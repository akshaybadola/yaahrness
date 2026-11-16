import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { boot, newSession, events, until } from './helpers.mjs'

const P = ['sandbox-egress', 'sandbox-podman', 'code-exec', 'approvals']
const dispatch = (b, s, name, args, id) => b.kernel.tools.dispatch(s, { id, name, args }, {})

test('egress plugin: sandbox joins ONLY the internal network and gets a per-session proxy credential', async () => {
  const b = await boot({ plugins: P, stub: true, env: { SANDBOX_NETWORK: 'auto' } }); try {
    const s = newSession(b)
    b.kernel.tools.policies = []
    const r = await dispatch(b, s, 'bash', { command: 'env | grep -i proxy' }, 'e1')
    assert.ok(r.ok, r.content)
    assert.match(r.content, /HTTPS_PROXY=http:\/\/.+@chatsbx-egress:3128/)
    const runs = b.stubArgv().filter((a) => a[0] === 'run')
    const proxy = runs.find((a) => a.includes('--name=chatsbx-egress')).join(' ')
    assert.match(proxy, /--network=chatsbx-internal,podman/)
    assert.match(proxy, /--read-only/); assert.match(proxy, /--cap-drop=ALL/)
    assert.ok(!proxy.includes('EGRESS_TEST_ALLOW_PRIVATE'))
    const sbx = runs.find((a) => a.some((x) => x.startsWith('--name=chatsbx-') && !x.includes('egress'))).join(' ')
    assert.match(sbx, /--network=chatsbx-internal(\s|$)/); assert.ok(!/--network=[^ ]*podman/.test(sbx))
    assert.ok(b.stubArgv().some((a) => a[0] === 'network' && a[1] === 'create' && a.includes('--internal')))
    // the credential is the same HMAC the proxy checks
    const eg = b.kernel.services.get('egress').impl
    assert.ok(r.content.includes(eg.tokenFor(s)))
    // two sessions get different credentials
    assert.notEqual(eg.tokenFor(s), eg.tokenFor('other'))
  } finally { await b.close() }
})

test('egress_allow is APPROVE tier: pauses even in auto mode; deny leaves list unchanged; approve adds', async () => {
  const b = await boot({ plugins: P, stub: true }); try {
    const s = newSession(b); const eg = b.kernel.services.get('egress').impl
    assert.deepEqual(eg.list().sort(), ['files.pythonhosted.org', 'pypi.org', 'registry.npmjs.org'])
    const p = dispatch(b, s, 'egress_allow', { domain: 'huggingface.co', reason: 'models' }, 'g1')
    await until(() => b.kernel.tools.pending.has(`${s}:g1`), 2000)
    b.kernel.tools.resolveApproval(s, 'g1', { granted: false, by: 'user', reason: 'no' })
    assert.equal((await p).denied, true); assert.ok(!eg.list().includes('huggingface.co'))
    const p2 = dispatch(b, s, 'egress_allow', { domain: 'https://HuggingFace.co/some/path', reason: 'models' }, 'g2')
    await until(() => b.kernel.tools.pending.has(`${s}:g2`), 2000)
    b.kernel.tools.resolveApproval(s, 'g2', { granted: true, by: 'user' })
    assert.ok((await p2).ok); assert.ok(eg.isAllowed('huggingface.co')); assert.ok(!eg.isAllowed('www.huggingface.co'))
    assert.match(fs.readFileSync(path.join(b.home, 'plugins/sandbox-egress/allow.txt'), 'utf8'), /huggingface\.co/)
  } finally { await b.close() }
})

test('egress_allow rejects IPs, bare TLD wildcards, junk; wildcard subdomain matching', async () => {
  const b = await boot({ plugins: P, stub: true }); try {
    const eg = b.kernel.services.get('egress').impl
    for (const bad of ['127.0.0.1', '10.0.0.1', '*.com', 'localhost', 'a b.com', '', 'x..com', '[::1]']) assert.throws(() => eg.add(bad), bad)
    eg.add('*.githubusercontent.com')
    assert.ok(eg.isAllowed('raw.githubusercontent.com')); assert.ok(!eg.isAllowed('githubusercontent.com')); assert.ok(!eg.isAllowed('evilgithubusercontent.com'))
  } finally { await b.close() }
})

test('egress: the agent is told which domains are open and how to ask for more', async () => {
  const b = await boot({ plugins: P, stub: true }); try {
    const txt = b.kernel.collectContext('x').map((c) => c.text).join('\n')
    assert.match(txt, /pypi\.org/); assert.match(txt, /egress_allow/)
  } finally { await b.close() }
})
