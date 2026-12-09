/**
 * kernel/netproxy.ts address checks: every spelling of a private address is private.
 *
 * Example:
 *   node --test tests/netproxy-ip.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { isPrivateIp, canonicalIp, ipv6Bytes } from '../kernel/netproxy.ts'

test('IPv4 private ranges', () => {
  for (const ip of [
    '127.0.0.1',
    '10.1.2.3',
    '192.168.0.1',
    '172.16.0.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '198.18.0.1',
    '224.0.0.1',
  ]) {
    assert.equal(isPrivateIp(ip), true, ip)
  }
  for (const ip of ['8.8.8.8', '172.32.0.1', '1.1.1.1']) {
    assert.equal(isPrivateIp(ip), false, ip)
  }
})

test('IPv6: loopback, ULA, link-local, multicast and every embedded-IPv4 form', () => {
  for (const ip of [
    '::1',
    '::',
    '0:0:0:0:0:0:0:1',
    'fd00::1',
    'fe80::1%eth0',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '0:0:0:0:0:ffff:7f00:0001',
    '::ffff:a9fe:a9fe',
    '64:ff9b::7f00:1',
    '2002:7f00:1::',
    '::127.0.0.1',
  ]) {
    assert.equal(isPrivateIp(ip), true, ip)
  }
  for (const ip of ['2606:4700:4700::1111', '::ffff:8.8.8.8', '64:ff9b::808:808']) {
    assert.equal(isPrivateIp(ip), false, ip)
  }
  assert.equal(isPrivateIp('not-an-ip'), true, 'unparsable fails closed')
})

test('canonicalIp unwraps embedded IPv4 and normalises IPv6', () => {
  assert.equal(canonicalIp('::ffff:7f00:1'), '127.0.0.1')
  assert.equal(canonicalIp('0:0::1'), canonicalIp('::1'))
  assert.equal(ipv6Bytes('1::2::3'), null)
})

test('a plugin host authenticates as "host:<group>" (encoded or not) and gets its members\' hosts', async () => {
  const http = await import('node:http')
  const { startNetProxy } = await import('../kernel/netproxy.ts')
  const { Capabilities } = await import('../kernel/caps.ts')
  const target = http.createServer((req, res) => res.end('hi'))
  await new Promise((r) => target.listen(0, '127.0.0.1', r))
  const tp = target.address().port
  const manifest = { id: 'm1', capabilities: { net: [`127.0.0.1:${tp}`] } }
  const kernel = {
    config: {},
    logger: { scope: () => ({ debug() {}, warn() {} }) },
    hosts: { members: (g) => (g === 'grp' ? ['m1'] : []) },
    plugins: { get: (id) => (id === 'm1' ? { manifest } : undefined) },
    caps: new Capabilities(),
  }
  const proxy = await startNetProxy(kernel)
  const u = new URL(proxy.envFor('host:grp').HTTP_PROXY)
  /** GET through the proxy with the given user part. */
  const get = (user) =>
    new Promise((resolve) => {
      const auth = Buffer.from(`${user}:${u.password}`).toString('base64')
      http.get(
        {
          host: '127.0.0.1',
          port: proxy.port,
          path: `http://127.0.0.1:${tp}/`,
          headers: { 'proxy-authorization': `Basic ${auth}` },
        },
        (r) => {
          let body = ''
          r.on('data', (d) => (body += d))
          r.on('end', () => resolve(`${r.statusCode} ${body}`))
        },
      )
    })
  try {
    assert.equal(await get(u.username), '200 hi', 'percent-encoded id')
    assert.equal(await get(decodeURIComponent(u.username)), '200 hi', 'decoded id')
    assert.match(await get('host:other'), /^407/)
  } finally {
    await proxy.close()
    target.close()
  }
})
