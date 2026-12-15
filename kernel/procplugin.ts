/**
 * Out-of-process plugins: any language, JSON-lines over stdio (JSON-RPC 2.0 flavoured).
 * Full spec: docs/PLUGIN_PROTOCOL.md
 *
 * Example (what a plugin process sees on stdin, one JSON object per line):
 *   {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocol":2,"id":"echo-py","config":{}}}
 * and answers on stdout:
 *   {"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"echo","description":"Echo text"}]}}
 */
import { spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Peer, lines } from './rpc.ts'
import { kernelMethods } from './remote.ts'
import { pluginEnv } from './sandboxenv.ts'
import {
  confinement,
  mounts,
  bwrapCommand,
  bwrapBin,
  refusedMount,
  interpreterMounts,
  commandRoots,
  netMode,
} from './confine.ts'
import { SHIM_PORT } from './netshim.ts'

/** The Python SDK shipped with the kernel (put on PYTHONPATH of every process plugin). */
const PY_SDK = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'sdk', 'python')

/** The forwarder that wraps a process plugin in its own network namespace. */
const SHIM = fileURLToPath(new URL('./netshim.ts', import.meta.url))

/** Version of the stdio protocol, sent to plugins in `initialize`. */
export const PROTOCOL = 2

/**
 * Spawn a process plugin, run the `initialize` handshake and register what it declares
 * (tools, event subscriptions, context blocks) on the kernel API object `k`.
 *
 * @throws {Error} when the process cannot start or does not answer within 10 s
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
export async function startProcessPlugin({
  kernel,
  manifest,
  k,
  config,
}: {
  kernel: any
  manifest: any
  k: any
  config: Record<string, unknown>
}): Promise<void> {
  const [cmd, ...args] = manifest.command
  const conf = await confinement(kernel, manifest)
  // confined and declaring net: its own network namespace, the egress proxy only (netMode)
  const net = conf.mode === 'bwrap' ? netMode(kernel, [manifest]) : 'host'
  const viaProxy = net === 'proxy'
  const env = pluginEnv(
    kernel,
    manifest,
    {
      PYTHONUNBUFFERED: '1',
      PYTHONPATH: PY_SDK,
      HARNESS_PLUGIN_ID: manifest.id,
    },
    viaProxy ? SHIM_PORT : undefined,
  )
  const log = kernel.logger.scope(manifest.id)
  let argv = [cmd, args]
  if (conf.mode === 'bwrap') {
    const interpreter = await interpreterMounts(kernel, manifest, {
      cmd,
      env,
      skip: [manifest.dir, PY_SDK, ...commandRoots(cmd, manifest.dir)],
    })
    if (interpreter?.error) {
      log.warn(interpreter.error)
    }
    for (const r of interpreter?.refused || []) {
      log.warn(`interpreter folder not mounted: ${r.path} (${r.why})`)
    }
    const m = mounts(kernel, manifest, {
      dataDir: k.dataDir,
      sdk: PY_SDK,
      cmd,
      config,
      interpreter,
    })
    for (const p of [...m.ro, ...m.rw]) {
      const why = refusedMount(kernel, p, k.dataDir)
      if (why) {
        throw new Error(`refusing to mount "${path.resolve(p)}": ${why}`)
      }
    }
    const b = bwrapCommand({
      cmd,
      args,
      cwd: manifest.dir,
      ...m,
      net: net === 'host',
      proxy: viaProxy
        ? { socket: kernel.netproxy.socket, shim: { node: process.execPath, script: SHIM } }
        : undefined,
      home: k.dataDir,
      userns: conf.userns !== false,
      bin: bwrapBin(kernel),
    })
    argv = [b.cmd, b.args]
    manifest.confinement = {
      mode: 'bwrap',
      ro: m.ro,
      rw: m.rw,
      net: net === 'host',
      network: net,
      userns: conf.userns !== false,
      pending: m.pending,
      mounts: m.list,
      interpreter: interpreter && {
        python: interpreter.python,
        version: interpreter.version,
        editable: interpreter.editable,
        refused: interpreter.refused,
        ...(interpreter.error ? { error: interpreter.error } : {}),
      },
    }
    if (conf.userns === false) {
      log.warn(`bwrap runs without the ban on nested user namespaces: ${conf.why}`)
    }
    for (const r of m.pending) {
      log.warn(`not mounted until approved in Settings: ${r.path} (${r.mode}, from ${r.source})`)
    }
  } else {
    manifest.confinement = { mode: 'none', why: conf.why }
    log.warn(`running unconfined: ${conf.why}`)
  }
  kernel.log.debug(`starting process plugin "${manifest.id}"`, {
    command: manifest.command,
    cwd: manifest.dir,
    env: Object.keys(env).join(','),
    confinement: manifest.confinement,
  })
  const child = spawn(argv[0], argv[1], {
    cwd: manifest.dir,
    stdio: ['pipe', 'pipe', 'pipe'],
    env,
  })
  kernel.log.debug(`process plugin "${manifest.id}" spawned`, { pid: child.pid })
  manifest.pid = child.pid // host pid (bwrap's when confined; the plugin sees its own pid namespace)
  const peer = new Peer({
    name: 'kernel',
    /** Send one JSON-lines message to the plugin (ignored once its stdin is closed). */
    send: (o) => {
      if (child.stdin.writable) {
        child.stdin.write(JSON.stringify(o) + '\n')
      }
    },
    methods: kernelMethods({
      kernel,
      /** Every request of this process comes from this one plugin. */
      resolve: () => ({ id: manifest.id, k, manifest, config }),
    }),
  })
  const tail: string[] = [] // last stderr lines, attached to exit and start-up errors
  child.on('error', (e: NodeJS.ErrnoException) => {
    log.error(`could not start ${JSON.stringify(manifest.command)} in ${manifest.dir}`, e)
    peer.close(
      `could not start "${cmd}": ${e.message}${e.code === 'ENOENT' ? ' (not installed or not on PATH)' : ''}`,
    )
  })
  child.on('exit', (code, sig) => {
    const why = `plugin process exited (${sig || `code ${code}`})${tail.length ? `; last stderr: ${tail.slice(-5).join(' | ')}` : ''}`
    const say = code === 0 ? log.info : log.error
    say(why)
    peer.close(why)
  })
  lines(
    child.stderr,
    () => {},
    (line) => {
      tail.push(line)
      if (tail.length > 20) {
        tail.shift()
      }
      log.warn(line)
    },
  )
  log.debug('starting process plugin', {
    command: manifest.command.join(' '),
    secrets:
      Object.keys(env)
        .filter(
          (key) =>
            ![
              'PATH',
              'HOME',
              'LANG',
              'PYTHONUNBUFFERED',
              'PYTHONPATH',
              'HARNESS_PLUGIN_ID',
            ].includes(key) && !/_proxy$/i.test(key),
        )
        .join(',') || '-',
    proxy: env.HTTPS_PROXY ? 'yes' : 'no',
  })
  lines(
    child.stdout,
    (m) => peer.receive(m),
    (line) =>
      log.warn(`non-JSON line on stdout (ignored; use stderr for prints): ${line.slice(0, 200)}`),
  )

  const init = await Promise.race([
    peer.call('initialize', {
      protocol: PROTOCOL,
      id: manifest.id,
      config,
      dataDir: k.dataDir,
      home: kernel.home,
      userHome: os.homedir(),
      confinement: manifest.confinement,
    }),
    new Promise((_, rej) =>
      setTimeout(
        () =>
          rej(
            new Error(
              `initialize timed out after 10s (the process did not answer on stdout)${tail.length ? `; last stderr: ${tail.slice(-5).join(' | ')}` : ''}`,
            ),
          ),
        10_000,
      ),
    ),
  ]).catch((e) => {
    child.kill('SIGKILL')
    throw e
  })
  k.onStop(async () => {
    peer.notify('shutdown', {})
    setTimeout(() => child.kill('SIGKILL'), 2000).unref()
  })

  for (const t of init?.tools || []) {
    // `envelope: {check, pin, validate}` (booleans): how a mandate may cover this tool; each is
    // answered by the plugin as an `envelope.<name>` request (same arguments as k.tools.register)
    const hooks = (['check', 'pin', 'validate'] as const).filter((h) => t.envelope?.[h] === true)
    const envelope = Object.fromEntries(
      hooks.map((h) => [
        h,
        /** Ask the plugin process; the kernel applies its own deadline and fails closed. */
        (envelope: unknown, a: unknown, ctx: unknown) =>
          peer.call('envelope.' + h, {
            tool: t.name,
            envelope,
            ...(h === 'validate' ? {} : h === 'pin' ? { ctx: a } : { args: a, ctx }),
          }),
      ]),
    )
    k.tools.register({
      ...(hooks.length ? { envelope: { ...envelope, timeoutMs: t.envelope.timeoutMs } } : {}),
      name: t.name,
      description: t.description || '',
      parameters: t.parameters || { type: 'object', properties: {} },
      tier: t.tier || 'READ',
      timeoutMs: t.timeoutMs || 0,
      ...(t.toolset !== undefined ? { toolset: t.toolset } : {}),
      /** Forward the tool call to the plugin process. */
      run: async (a: any, ctx: any) => {
        /** Tell the plugin process that the user cancelled this call. */
        const onAbort = () =>
          peer.notify('tool.cancel', { call_id: ctx.callId, session: ctx.session })
        ctx.signal.addEventListener('abort', onAbort, { once: true })
        try {
          return await peer.call('tool.call', {
            tool: t.name,
            args: a,
            session: ctx.session,
            call_id: ctx.callId,
          })
        } finally {
          ctx.signal.removeEventListener('abort', onAbort)
        }
      },
    })
  }
  if (init?.effectiveConfig && typeof init.effectiveConfig === 'object') {
    k.settings.effective(() => init.effectiveConfig)
  }
  for (const kind of init?.userEvents || []) {
    k.events.acceptUser(kind)
  }
  for (const kind of init?.subscribe || []) {
    k.events.on(kind, (event: any) => peer.notify('event', { event }))
  }
  for (const c of init?.context || []) {
    k.context.add({
      id: c.id,
      requiresTools: !!c.requiresTools,
      order: c.order,
      ...(c.toolset !== undefined ? { toolset: c.toolset } : {}),
      ...(c.playbook !== undefined ? { playbook: c.playbook } : {}),
      /** Context text is fixed by the plugin at initialize time. */
      system: () => c.text,
    })
  }
  if (init?.ready === false) {
    return
  }
  peer.notify('ready', {})
}
