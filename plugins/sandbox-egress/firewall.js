/**
 * nftables lockdown of a sandbox container's network namespace: the container may talk to
 * loopback and to the egress proxy's address:port, nothing else (IPv4 and IPv6, in and out).
 * The rules are written from the HOST with `nsenter` into the container's user + network
 * namespaces, using the host's nft binary, so the image needs no nft and the container (which
 * runs with --cap-drop=ALL) cannot change them.
 *
 * Example:
 *   const rules = buildRules('169.254.1.2', 3128)
 *   await applyFirewall({ pid: 12345, addr: '169.254.1.2', port: 3128 })
 *   proxyAddrFromHosts('169.254.1.2 host.containers.internal host.docker.internal\n')
 *   // '169.254.1.2'
 */
import net from 'node:net'
import { spawn } from 'node:child_process'

/** Name of the nftables table the rules live in (checked after applying). */
export const TABLE = 'sandbox'

/**
 * The complete ruleset for one container (replaces anything already there).
 *
 * @param {string} addr  proxy IP as seen from inside the container
 * @param {number} port  proxy port
 * @returns {string} nft script
 * @throws {Error} when addr is not an IP literal or port is out of range
 */
export function buildRules(addr, port) {
  if (!net.isIP(addr)) {
    throw new Error(`proxy address "${addr}" is not an IP address`)
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`invalid proxy port "${port}"`)
  }
  const family = net.isIPv6(addr) ? 'ip6' : 'ip'
  return `flush ruleset
table inet ${TABLE} {
  chain output {
    type filter hook output priority 0; policy drop;
    oif "lo" accept
    ct state established,related accept
    ${family} daddr ${addr} tcp dport ${port} accept
    reject with icmpx type admin-prohibited
  }
  chain input {
    type filter hook input priority 0; policy drop;
    iif "lo" accept
    ct state established,related accept
  }
}
`
}

/**
 * Find the host's address (host.containers.internal) in a container's /etc/hosts.
 *
 * @param {string} text  contents of /etc/hosts
 * @param {string} [name]  host name to look up
 * @returns {string | null} first matching IP (IPv4 preferred)
 */
export function proxyAddrFromHosts(text, name = 'host.containers.internal') {
  const found = []
  for (const raw of String(text).split('\n')) {
    const [ip, ...names] = raw.replace(/#.*/, '').trim().split(/\s+/)
    if (ip && names.includes(name) && net.isIP(ip)) {
      found.push(ip)
    }
  }
  return found.find((ip) => net.isIPv4(ip)) || found[0] || null
}

/**
 * Run a command, optionally feeding stdin. Never throws.
 *
 * @param {string} cmd
 * @param {string[]} args
 * @param {string} [input]
 * @returns {Promise<{code: number, out: string}>}
 */
function run(cmd, args, input) {
  return new Promise((resolve) => {
    let out = ''
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000)
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (out += d))
    child.on('error', (err) => {
      clearTimeout(timer)
      resolve({ code: -1, out: err.code === 'ENOENT' ? `'${cmd}' was not found` : err.message })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? -1, out })
    })
    child.stdin.end(input || '')
  })
}

/**
 * Write the ruleset into the namespaces of process `pid` and verify it is in place.
 *
 * @param {{pid: number|string, addr: string, port: number, nsenter?: string, nft?: string}} opts
 * @returns {Promise<void>}
 * @throws {Error} when nsenter/nft fail or the table is missing afterwards
 */
export async function applyFirewall({ pid, addr, port, nsenter = 'nsenter', nft = 'nft' }) {
  if (!/^[1-9]\d*$/.test(String(pid))) {
    throw new Error(`invalid container pid "${pid}"`)
  }
    // debugger;
  const enter = ['-t', String(pid), '-U', '-n', '--preserve-credentials', nft]
  const applied = await run(nsenter, [...enter, '-f', '-'], buildRules(addr, port))
  if (applied.code !== 0) {
    throw new Error(`could not apply the sandbox firewall: ${applied.out.trim()}`)
  }
  const check = await run(nsenter, [...enter, 'list', 'table', 'inet', TABLE])
  if (check.code !== 0 || !/policy drop/.test(check.out)) {
    throw new Error(`sandbox firewall not in place after applying it: ${check.out.trim()}`)
  }
}
