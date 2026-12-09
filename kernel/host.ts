/**
 * Kernel host: owns the running kernel so it can be restarted in-process after configuration
 * changes (harness.config.json or the env file). serve.ts and the Vite middleware talk to the host;
 * requests that arrive during a restart wait for the new kernel.
 *
 * Example:
 *   const host = await createHost({ root: process.cwd() })
 *   app.use('/api', host.handler)
 *   await host.restart()       // stop plugins, re-read env file + config, start again
 */
import path from 'node:path'
import fs from 'node:fs'
import { createKernel } from './index.ts'
import type { Kernel } from './index.ts'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { applyEnvFile, resolveLocations } from './settings.ts'
import { env } from './util.ts'
import { readConfig } from './configfile.ts'
import { createAuth } from './auth.ts'

/* eslint-disable @typescript-eslint/no-explicit-any */
/** The host: the running kernel, restarts, the request handler and the sign-in. */
export interface Host {
  auth: ReturnType<typeof createAuth>
  ports: Set<number>
  kernel: Kernel | null
  restartNeeded: boolean
  restarting: boolean
  root: string
  home: string
  configPath: string | null
  envPath: string | null
  start(): Promise<Kernel>
  restart(): Promise<Kernel>
  stop(): Promise<void>
  handler(req: IncomingMessage, res: ServerResponse, next?: () => void): Promise<unknown>
  readonly rootHandlers: any[]
  [k: string]: any
}

/**
 * Create the host and start the first kernel.
 */
export async function createHost({
  root = process.cwd(),
  home,
}: { root?: string; home?: string } = {}): Promise<Host> {
  root = path.resolve(root)
  home = path.resolve(home || env('HARNESS_HOME') || path.join(root, 'harness-data'))
  let ready: Promise<Kernel> | null = null
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })

  const host: Host = {
    /** Sign-in state (token file in the home); kept across in-process restarts. */
    auth: createAuth({ home, warn: (line) => console.warn(`harness: ${line}`) }),
    /** Ports the server listens on (registered by serve.ts / the Vite plugin; never proxied to). */
    ports: new Set<number>(),
    kernel: null,
    restartNeeded: false,
    restarting: false,
    root,
    home,
    configPath: null,
    envPath: null,

    /** Start a kernel from the env file and config file (locations re-read each start). */
    async start() {
      fs.mkdirSync(home, { recursive: true, mode: 0o700 })
      const where = resolveLocations(root, home)
      host.configPath = where.config.path
      host.envPath = where.env.path
      applyEnvFile(host.envPath)
      const config = readConfig(host.configPath, {})
      host.kernel = await createKernel({
        root,
        home,
        config,
        configPath: host.configPath,
        envPath: host.envPath,
        host,
      })
      host.restartNeeded = false
      return host.kernel
    },

    /**
     * Stop every plugin and start a fresh kernel (same API token: signed-in browsers stay signed in).
     */
    async restart() {
      if (ready && host.restarting) {
        return ready
      }
      host.restarting = true
      ready = (async () => {
        try {
          await host.kernel?.stop()
        } catch (e) {
          host.kernel?.log?.error?.('stopping the kernel failed', e)
        }
        try {
          return await host.start()
        } finally {
          host.restarting = false
        }
      })()
      return ready
    },

    /**
     * Register the port the server listens on and return the one-time login URL to print.
     */
    listening(base: any) {
      const port = Number(new URL(base).port) || 80
      host.ports.add(port)
      return host.auth.loginUrl(base)
    },

    /** Stop the current kernel. */
    async stop() {
      await host.kernel?.stop()
    },

    /** Connect-style handler that always reaches the current kernel. */
    handler: async (req: any, res: any, next: any) => {
      if (host.restarting) {
        await ready
      }
      try {
        if (!host.kernel) {
          res.writeHead(503, { 'Content-Type': 'application/json' })
          return res.end(JSON.stringify({ error: { message: 'the kernel is starting' } }))
        }
        return await host.kernel.handler(req, res, next)
      } catch (e) {
        // last resort: an error that escaped the kernel's handler answers 500 instead of ending
        // the server process as an unhandled rejection
        host.kernel?.log?.error?.(`request ${req.method} ${req.url} failed`, e)
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
        }
        res.end(JSON.stringify({ error: { message: 'internal error' } }))
      }
    },

    /** Root handlers (the web UI) of the current kernel. */
    get rootHandlers() {
      return host.kernel?.rootHandlers || []
    },
  }
  ready = host.start()
  await ready
  return host
}
