/**
 * Tests for the sandbox-egress plugin wired to sandbox-podman (using the podman stub): container
 * flags, the nft lockdown (fail closed), the host proxy, the APPROVE-tier allowlist tool and domain checks.
 *
 * Example:
 *   REPO=$PWD node --test tests/egress-plugin.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { boot, newSession, events, until, REPO, allowAll } from './helpers.mjs'

const P = ['sandbox-egress', 'sandbox-podman', 'code-exec', 'approvals']
/** Dispatch a tool call through the kernel as the agent would. */
const dispatch = (b, s, name, args, id) => b.kernel.tools.dispatch(s, { id, name, args }, {})

/** Environment for egress tests on the podman stub (the nsenter stub records the firewall). */
const egressEnv = (port, extra = {}) => ({
  SANDBOX_NETWORK: 'auto',
  SANDBOX_EGRESS_PORT: String(port),
  SANDBOX_EGRESS_PROXY_ADDR: '127.0.0.1',
  SANDBOX_NFT: path.join(REPO, 'tests/bin/nsenter'),
  ...extra,
})

/** Calls recorded by the nsenter stub. */
const nsenterCalls = (b) =>
  fs.existsSync(path.join(b.stubDir, 'nsenter.log'))
    ? fs
        .readFileSync(path.join(b.stubDir, 'nsenter.log'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : []

test('egress plugin: pasta network, proxy env, and the nft lockdown before any command runs', async () => {
  const port = 20000 + Math.floor(Math.random() * 20000)
  const b = await boot({ plugins: P, stub: true, env: egressEnv(port) })
  try {
    const s = newSession(b)
    allowAll(b)
    const r = await dispatch(b, s, 'bash', { command: 'env | grep -i proxy' }, 'e1')
    assert.ok(r.ok, r.content)
    assert.match(r.content, new RegExp(`HTTPS_PROXY=http://127\\.0\\.0\\.1:${port}`))

    const calls = b.stubArgv()
    const runAt = calls.findIndex((a) => a[0] === 'run' && a.some((x) => x.startsWith('--name=')))
    // the address is pinned (SANDBOX_EGRESS_PROXY_ADDR): pasta's options are left as they are
    assert.ok(calls[runAt].includes('--network=pasta'), calls[runAt].join(' '))
    assert.match(calls[runAt].join(' '), /--cap-drop=ALL/)
    const inspectAt = calls.findIndex((a) => a[0] === 'inspect')
    const userExecAt = calls.findIndex((a) => a[0] === 'exec' && a.join(' ').includes('grep'))
    assert.ok(runAt < inspectAt && inspectAt < userExecAt, 'firewall applied before user code')

    const fw = nsenterCalls(b).filter((c) => c.args.includes('-f'))
    assert.equal(fw.length, 1)
    assert.deepEqual(fw[0].args.slice(0, 5).concat(fw[0].args.slice(6)), [
      '-t',
      fw[0].args[1],
      '-U',
      '-n',
      '--preserve-credentials',
      '-f',
      '-',
    ])
    assert.match(fw[0].input, new RegExp(`ip daddr 127\\.0\\.0\\.1 tcp dport ${port} accept`))
    assert.match(fw[0].input, /policy drop/)

    // the host proxy is running and enforces the allowlist
    const denied = await fetch(`http://127.0.0.1:${port}/`, { method: 'GET' }).catch((e) => e)
    assert.ok(!(denied instanceof Error), String(denied))
    assert.equal(denied.status, 400) // origin-form request: the proxy wants an absolute URI
  } finally {
    await b.close()
  }
})

test('egress plugin: slirp4netns reaches a loopback proxy at 10.0.2.2 with allow_host_loopback', async () => {
  const port = 20000 + Math.floor(Math.random() * 20000)
  const env = egressEnv(port, {
    SANDBOX_EGRESS_PROXY_ADDR: '',
    SANDBOX_EGRESS_NETWORK: 'slirp4netns:mtu=1500,allow_host_loopback=false',
  })
  const b = await boot({ plugins: P, stub: true, env })
  try {
    const s = newSession(b)
    allowAll(b)
    const r = await dispatch(b, s, 'bash', { command: 'env | grep -i proxy' }, 's1')
    assert.ok(r.ok, r.content)
    assert.match(r.content, new RegExp(`HTTPS_PROXY=http://10\\.0\\.2\\.2:${port}`))
    assert.doesNotMatch(r.content, /host\.containers\.internal/)
    const run = b.stubArgv().find((a) => a[0] === 'run' && a.some((x) => x.startsWith('--name=')))
    assert.ok(
      run.includes('--network=slirp4netns:allow_host_loopback=true,mtu=1500'),
      run.join(' '),
    )
    const fw = nsenterCalls(b).filter((c) => c.args.includes('-f'))
    assert.match(fw[0].input, new RegExp(`ip daddr 10\\.0\\.2\\.2 tcp dport ${port} accept`))
  } finally {
    await b.close()
  }
})

test('egress plugin: pasta reaches a loopback proxy at 169.254.1.2 (map-host-loopback)', async () => {
  const port = 20000 + Math.floor(Math.random() * 20000)
  const b = await boot({
    plugins: P,
    stub: true,
    env: egressEnv(port, { SANDBOX_EGRESS_PROXY_ADDR: '' }),
  })
  try {
    const s = newSession(b)
    allowAll(b)
    const r = await dispatch(b, s, 'bash', { command: 'env | grep -i proxy' }, 'p1')
    assert.ok(r.ok, r.content)
    assert.match(r.content, new RegExp(`HTTPS_PROXY=http://169\\.254\\.1\\.2:${port}`))
    const run = b.stubArgv().find((a) => a[0] === 'run' && a.some((x) => x.startsWith('--name=')))
    assert.ok(
      run.includes('--network=pasta:--map-guest-addr,none,--map-host-loopback,169.254.1.2'),
      run.join(' '),
    )
    const fw = nsenterCalls(b).filter((c) => c.args.includes('-f'))
    assert.match(fw[0].input, new RegExp(`ip daddr 169\\.254\\.1\\.2 tcp dport ${port} accept`))
  } finally {
    await b.close()
  }
})

test('loopbackNetwork: other networks, a proxy off loopback, a pinned address, own pasta mapping', async () => {
  const { loopbackNetwork } = await import('../plugins/sandbox-podman/engine.ts')
  const env = { HTTP_PROXY: 'http://host.containers.internal:3128' }
  const p = { host: 'host.containers.internal', addr: null, port: 3128, env, loopback: true }
  assert.equal(loopbackNetwork('bridge', p).net, 'bridge')
  assert.equal(loopbackNetwork('slirp4netns', { ...p, loopback: false }).net, 'slirp4netns')
  assert.equal(loopbackNetwork('pasta', { ...p, loopback: false }).net, 'pasta')
  assert.equal(
    loopbackNetwork('slirp4netns', { ...p, pinned: true, addr: '192.168.1.5' }).proxy.addr,
    '192.168.1.5',
  )
  const own = 'pasta:--map-host-loopback,10.9.9.9'
  assert.equal(loopbackNetwork(own, p).net, own)
  const sl = loopbackNetwork('slirp4netns', p)
  assert.equal(sl.net, 'slirp4netns:allow_host_loopback=true')
  assert.deepEqual(sl.proxy.env, { HTTP_PROXY: 'http://10.0.2.2:3128' })
  const pa = loopbackNetwork('pasta:--mtu,1400', p)
  assert.equal(pa.net, 'pasta:--map-guest-addr,none,--map-host-loopback,169.254.1.2,--mtu,1400')
  assert.deepEqual(pa.proxy.env, { HTTP_PROXY: 'http://169.254.1.2:3128' })
})

test('egress plugin: a failed lockdown kills the container and the command never runs', async () => {
  const port = 20000 + Math.floor(Math.random() * 20000)
  const b = await boot({ plugins: P, stub: true, env: egressEnv(port, { STUB_NFT_FAIL: '1' }) })
  try {
    const s = newSession(b)
    allowAll(b)
    const r = await dispatch(b, s, 'bash', { command: 'echo SHOULD-NOT-RUN' }, 'f1')
    assert.equal(r.ok, false)
    assert.match(r.content, /lockdown failed/)
    const calls = b.stubArgv()
    assert.ok(calls.some((a) => a[0] === 'kill' && a.some((x) => x.startsWith('chatsbx-'))))
    assert.ok(!calls.some((a) => a[0] === 'exec' && a.join(' ').includes('SHOULD-NOT-RUN')))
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
    const txt = (await b.kernel.collectContext('x')).map((c) => c.text).join('\n')
    assert.match(txt, /pypi\.org/)
    assert.match(txt, /egress_allow/)
  } finally {
    await b.close()
  }
})
