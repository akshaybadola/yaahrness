/**
 * Plugin hosts: Node processes that run Node plugins out of the kernel process. Plugins in one host
 * ("group") share the process; the kernel talks to it over the Node IPC channel with the same
 * JSON-RPC peer and request set as process plugins (kernel/rpc.js, kernel/remote.js), so every `k`
 * call is executed on the plugin's own `k` in the kernel: same capability checks, same attribution.
 *
 * A host starts with:
 *   - the environment from kernel/sandboxenv.js (declared secrets of its members, egress proxy),
 *   - Node's permission model: read access to its members' folders, the host runtime and
 *     node_modules; write access to its members' data folders; child processes and workers only
 *     when a member declares `capabilities.exec`,
 *   - bwrap around the whole process (kernel/confine.ts, the same sandbox as a process plugin): the
 *     folders above and nothing else, no network unless a member declares `capabilities.net`, no
 *     nested user namespaces. The Node IPC channel is the only way out. `plugins.confine.mode`
 *     "none" (or "auto" where bwrap does not work) runs it with the permission model alone and a
 *     warning; `plugins.confine.require` refuses that.
 *
 * Which plugins run where is explicit (kernel config `plugins.runtime`, see kernel/plugins.js).
 *
 * Example:
 *   kernel.hosts.plan(new Map([['contrib', [manifestA, manifestB]]]))
 *   await kernel.hosts.load('contrib', manifestA, k, config)
 */
import {
  requestedMounts,
  refusedMount,
  hostConfinement,
  bwrapCommand,
  netMode,
  bwrapBin,
  commandRoots,
} from './confine.ts'
import { fork, spawn } from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Peer, lines } from './rpc.ts'
import type { ChildProcess } from 'node:child_process'
import { kernelMethods } from './remote.ts'
import { SHIM_PORT, SHIM_SOCKET } from './netshim.ts'
import { readableSecrets } from './secrets.ts'
import { pluginEnv } from './sandboxenv.ts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
/** Entry script of a plugin host process. */
const HOST_MAIN = path.join(HERE, 'host', 'main.ts')

/** All plugin host processes of a kernel. */
/* eslint-disable @typescript-eslint/no-explicit-any */
interface HostGroup {
  child: ChildProcess
  confinement: Record<string, unknown>
  peer: Peer
  members: Map<string, { id: string; k: any; manifest: any; config: any }>
}

export class PluginHosts {
  readonly kernel: any
  /** group -> manifests planned for it */
  planned = new Map<string, any[]>()
  readonly groups = new Map<string, HostGroup>()
  /** Hosts being started (a group's members load one after another and share one host). */
  private readonly starting = new Map<string, Promise<HostGroup>>()

  /** `kernel`: the kernel whose plugins these hosts run. */
  constructor(kernel: any) {
    this.kernel = kernel
  }

  /**
   * Record which manifests will share each host (the environment and permissions of a host are
   * fixed when it starts, so they are computed from the whole plan).
   */
  plan(plan: Map<string, any[]>) {
    this.planned = plan
  }

  /** Plugin ids running (or planned) in a group. */
  members(group: string) {
    return (this.planned.get(group) || []).map((m: any) => m.id)
  }

  /** Data folder of a plugin (same path as `k.dataDir`). */
  dataDir(id: string) {
    const d = path.join(this.kernel.home, 'plugins', id)
    fs.mkdirSync(d, { recursive: true, mode: 0o700 })
    return d
  }

  /** How a started group's process is isolated (the shape `confinement` has in GET /hello). */
  confinementOf(group: string): Record<string, unknown> | undefined {
    return this.groups.get(group)?.confinement
  }

  /**
   * The running host of a group, starting it first when needed.
   *
   * @throws {Error} when the host cannot be confined and confinement is required
   */
  ensure(group: string): Promise<HostGroup> {
    const have = this.groups.get(group)
    if (have) {
      return Promise.resolve(have)
    }
    let p = this.starting.get(group)
    if (!p) {
      p = this.spawn(group).finally(() => this.starting.delete(group))
      this.starting.set(group, p)
    }
    return p
  }

  /**
   * Start the host process of a group.
   */
  async spawn(group: string): Promise<HostGroup> {
    const kernel = this.kernel
    const manifests = this.planned.get(group) || []
    const conf = await hostConfinement(kernel, manifests)
    const reads = new Set([HERE, path.join(kernel.root, 'node_modules')])
    const writes = new Set<string>()
    for (const m of manifests) {
      reads.add(m.dir)
      reads.add(this.dataDir(m.id))
      writes.add(this.dataDir(m.id))
      // folders beyond its own only once approved (plugins.approvedMounts) or granted
      for (const r of requestedMounts(kernel, m)) {
        if (!r.approved || refusedMount(kernel, r.path, this.dataDir(m.id))) {
          kernel.log.warn(`${m.id}: not granted until approved in Settings: ${r.path} (${r.mode})`)
          continue
        }
        reads.add(r.path)
        if (r.mode === 'rw') {
          writes.add(r.path)
        }
      }
    }
    const noPermissions = kernel.config.plugins?.hostPermissions === false
    const execArgv = noPermissions
      ? []
      : [
          '--permission',
          ...[...reads].map((p) => `--allow-fs-read=${p}`),
          ...[...writes].map((p) => `--allow-fs-write=${p}`),
          ...(manifests.some((m: any) => m.capabilities?.exec)
            ? ['--allow-child-process', '--allow-worker']
            : []),
        ]
    // confined and declaring net: its own network namespace, the egress proxy only (netMode)
    const netKind = conf.mode === 'bwrap' ? netMode(kernel, manifests) : 'host'
    const viaProxy = netKind === 'proxy'
    const env = pluginEnv(
      kernel,
      manifests,
      {
        HARNESS_HOST_GROUP: group,
        ...(viaProxy ? { HARNESS_NET_SOCKET: SHIM_SOCKET } : {}),
      },
      viaProxy ? SHIM_PORT : undefined,
    )
    kernel.log.debug(`starting plugin host "${group}"`, {
      members: manifests.map((m: any) => m.id).join(','),
      permissions: noPermissions ? 'off' : 'on',
      secrets:
        Object.keys(env)
          .filter((key) => !['PATH', 'HOME', 'LANG'].includes(key))
          .join(',') || '-',
    })
    kernel.log.debug(`plugin host "${group}" node flags`, { execArgv })
    const first = manifests[0]
    const data = first ? this.dataDir(first.id) : kernel.home
    let child: ChildProcess
    let confinement: Record<string, unknown>
    if (conf.mode === 'bwrap') {
      const b = bwrapCommand({
        cmd: process.execPath,
        args: [...execArgv, HOST_MAIN],
        cwd: data,
        ro: [...reads, ...commandRoots(process.execPath, data)].filter((p) => !writes.has(p)),
        rw: [...writes],
        net: netKind === 'host',
        proxy: viaProxy ? { socket: kernel.netproxy.socket } : undefined,
        userns: conf.userns !== false,
        home: data,
        bin: bwrapBin(kernel),
      })
      if (conf.userns === false) {
        kernel.log.warn(
          `plugin host "${group}": bwrap runs without the ban on nested user namespaces: ${conf.why}`,
        )
      }
      // the IPC channel is fd 3 and NODE_CHANNEL_FD in the environment; bwrap passes both on
      child = spawn(b.cmd, b.args, {
        env: { ...env, HOME: data },
        cwd: kernel.home,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        serialization: 'json',
      })
      confinement = {
        mode: 'bwrap',
        permissions: noPermissions ? 'off' : 'node',
        net: netKind === 'host',
        network: netKind,
        userns: conf.userns !== false,
        ro: [...reads],
        rw: [...writes],
      }
    } else {
      kernel.log.warn(`plugin host "${group}" runs without bwrap: ${conf.why}`)
      child = fork(HOST_MAIN, [], {
        execArgv,
        env,
        cwd: kernel.home,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        serialization: 'json',
      })
      confinement = noPermissions
        ? { mode: 'none', why: 'plugins.hostPermissions is false' }
        : { mode: 'node-permission', why: conf.why }
    }
    const members = new Map()
    const peer = new Peer({
      name: 'kernel',
      /** Send one message to the host (dropped once it is gone). */
      send: (o) => {
        if (child.connected) {
          child.send(o)
        }
      },
      methods: kernelMethods({
        kernel,
        /** A host request names the plugin it is made for. */
        resolve: (p) => {
          const r = members.get(p?.plugin)
          if (!r) {
            throw new Error(`plugin "${p?.plugin}" is not loaded in host "${group}"`)
          }
          return r
        },
      }),
    })
    child.on('message', (m) => peer.receive(m))
    child.on('exit', (code, sig) => {
      peer.close(`plugin host "${group}" exited (${sig || code})`)
      const say = code === 0 ? kernel.log.info : kernel.log.error
      say(
        `plugin host "${group}" exited (${sig || `code ${code}`}); its plugins' tools now fail until restart`,
        { members: [...members.keys()].join(',') || '-' },
      )
    })
    child.on('error', (e) => peer.close(`plugin host "${group}": ${e.message}`))
    const hostLog = kernel.logger.scope(`host:${group}`)
    hostLog.debug('host process started', { pid: child.pid })
    lines(
      child.stdout!,
      () => {},
      (line) => hostLog.info(line),
    )
    lines(
      child.stderr!,
      () => {},
      (line) => hostLog.warn(line),
    )
    kernel.stoppers.push(async () => {
      peer.notify('shutdown', {})
      setTimeout(() => child.kill('SIGKILL'), 2000).unref()
    })
    const g = { child, confinement, peer, members }
    this.groups.set(group, g)
    return g
  }

  /**
   * Load one Node plugin into its group's host and run its setup there.
   *
   * @throws {Error} when the host cannot start or the plugin's setup fails
   */
  async load(group: string, m: any, k: any, config: any) {
    const g = await this.ensure(group)
    g.members.set(m.id, { id: m.id, k, manifest: m, config })
    const secrets: Record<string, string> = {}
    // only secrets nobody else declares, or the operator granted (kernel/secrets.ts)
    for (const name of readableSecrets(this.kernel, m)) {
      if (process.env[name] !== undefined) {
        secrets[name] = process.env[name] as string
        this.kernel.caps.gate(m.id, m, 'secrets', name)
      }
    }
    try {
      await g.peer.call('plugin.load', {
        plugin: m.id,
        entry: path.join(m.dir, m.entry),
        init: {
          id: m.id,
          config,
          root: this.kernel.root,
          home: this.kernel.home,
          configPath: this.kernel.configPath ?? null,
          dataDir: this.dataDir(m.id),
          kernelVersion: k.kernelVersion,
          secrets,
        },
      })
    } catch (e) {
      g.members.delete(m.id)
      throw new Error(`setup in plugin host "${group}" failed: ${(e as Error).message}`, {
        cause: e,
      })
    }
  }
}
