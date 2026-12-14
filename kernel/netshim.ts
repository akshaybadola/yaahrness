/**
 * The way out of a plugin's own network namespace: a loopback port inside the sandbox that forwards
 * every connection to the kernel's egress proxy over a Unix socket the sandbox was given
 * (kernel/netproxy.ts). The plugin has no other route, so nothing it does can bypass the proxy.
 *
 * As a command it is the wrapper of a process plugin: it starts the forwarder, then runs the
 * plugin's command with the same stdin, stdout and stderr and exits with its status. A plugin host
 * calls `forward` itself (kernel/host/main.ts), because a wrapper would take the host's IPC channel.
 *
 * Example:
 *   node netshim.ts /run/net.sock 3128 -- python3 plugin.py
 *   forward('/run/net.sock', 3128)   // 127.0.0.1:3128 -> the socket
 */
import net from 'node:net'
import { spawn } from 'node:child_process'

/** The loopback port the forwarder listens on inside a sandbox (the proxy variables name it). */
export const SHIM_PORT = 3128

/** Where the proxy socket is bound inside a sandbox. */
export const SHIM_SOCKET = '/run/netproxy.sock'

/**
 * Copy `from` into `to` with backpressure, ending `to` when `from` ends. Not `from.pipe(to)`:
 * Readable.pipe compares `to` with `process.stdout`, and that getter creates process.stdout, which
 * sets O_NONBLOCK on fd 1. The plugin shares fd 1 (stdio 'inherit'), so its big JSON lines would
 * then fail half-written (EAGAIN) and reach the kernel as junk.
 */
function relay(from: net.Socket, to: net.Socket): void {
  from.on('data', (chunk) => {
    if (!to.write(chunk)) {
      from.pause()
    }
  })
  to.on('drain', () => from.resume())
  from.on('end', () => to.end())
  from.on('close', () => {
    if (!to.destroyed && !to.writableEnded) {
      to.end()
    }
  })
}

/**
 * Listen on `127.0.0.1:<port>` and pipe each connection to the Unix socket.
 *
 * @throws {Error} when the port cannot be bound
 */
export function forward(socket: string, port: number = SHIM_PORT): Promise<net.Server> {
  const server = net.createServer((client) => {
    const up = net.connect(socket)
    client.on('error', () => up.destroy())
    up.on('error', () => client.destroy())
    relay(client, up)
    relay(up, client)
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve(server))
  })
}

/**
 * The command: `<socket> <port> -- <cmd> [args...]`; runs `cmd` and returns its exit code.
 *
 * @throws {Error} on a malformed command line or when the forwarder cannot start
 */
export async function run(argv: string[]): Promise<number> {
  const at = argv.indexOf('--')
  const socket = argv[0]
  const port = Number(argv[1])
  const cmd = argv[at + 1]
  if (at !== 2 || !socket || !Number.isInteger(port) || !cmd) {
    throw new Error('usage: netshim.ts <socket> <port> -- <cmd> [args...]')
  }
  const server = await forward(socket, port)
  const child = spawn(cmd, argv.slice(at + 2), { stdio: 'inherit' })
  /** Pass a signal on to the plugin. */
  const pass = (sig: NodeJS.Signals) => () => child.kill(sig)
  process.on('SIGTERM', pass('SIGTERM'))
  process.on('SIGINT', pass('SIGINT'))
  return new Promise((resolve) => {
    child.on('error', (e) => {
      console.error(`netshim: could not start ${cmd}: ${e.message}`)
      server.close()
      resolve(127)
    })
    child.on('exit', (code, sig) => {
      server.close()
      resolve(code ?? (sig ? 128 : 1))
    })
  })
}

if ((import.meta as { main?: boolean }).main) {
  run(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e: unknown) => {
      console.error(e instanceof Error ? e.message : String(e))
      process.exit(2)
    },
  )
}
