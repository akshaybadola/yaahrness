/**
 * Kernel host: owns the running kernel so it can be restarted in-process after configuration
 * changes (the config file, harness.config.yaml). serve.ts and the Vite middleware talk to the
 * host; requests that arrive during a restart wait for the new kernel.
 *
 * Each start re-reads the config file, makes it private (0600: it holds API keys) and notes files
 * an older harness read that this one does not (`legacy`: harness.env, sandbox.env, a JSON config),
 * pointing at `npm run config:migrate`.
 *
 * Example:
 *   const host = await createHost({ root: process.cwd() })
 *   app.use('/api', host.handler)
 *   await host.restart()       // stop plugins, re-read the config file, start again
 */
import path from 'node:path'
import fs from 'node:fs'
import { createKernel } from './index.ts'
import type { Kernel } from './index.ts'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { legacyEnvPath, locationsPath, resolveLocations } from './settings.ts'
import { env } from './util.ts'
import { configFileProblem, isJsonConfig, readConfig, tightenMode } from './configfile.ts'
import { createAuth } from './auth.ts'
import { setDefaultHeaders } from './headers.ts'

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
  /** files an older harness read and this one ignores, with what to do (shown by GET /config) */
  legacy: Array<{ file: string; message: string }>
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
    legacy: [],

    /** Start a kernel from the config file (its location re-read each start). */
    async start() {
      fs.mkdirSync(home, { recursive: true, mode: 0o700 })
      const where = resolveLocations(root, home)
      host.configPath = where.config.path
      const warn = (line: string) => console.warn(`harness: ${line}`)
      tightenMode(host.configPath, warn)
      host.legacy = legacyFiles(home, host.configPath)
      for (const l of host.legacy) {
        warn(l.message)
      }
      const problem = configFileProblem(host.configPath, home)
      if (problem) {
        throw new Error(
          `refusing config file ${host.configPath}: ${problem} (fix it, or point ` +
            `${where.config.variable} or ${locationsPath(home)} at another file by hand)`,
        )
      }
      const config = readConfig(host.configPath, {})
      host.kernel = await createKernel({
        root,
        home,
        config,
        configPath: host.configPath,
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
      setDefaultHeaders(res)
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

/**
 * Files an older harness read that are ignored now, each with a one-line message.
 */
export function legacyFiles(
  home: string,
  configPath: string,
): Array<{ file: string; message: string }> {
  const out: Array<{ file: string; message: string }> = []
  const migrate = 'run `npm run config:migrate` to move it into the config file'
  const envFile = legacyEnvPath(home)
  if (fs.existsSync(envFile)) {
    out.push({ file: envFile, message: `${envFile} is no longer read: ${migrate}` })
  }
  const sandboxEnv = path.join(home, 'sandbox.env')
  if (fs.existsSync(sandboxEnv)) {
    out.push({
      file: sandboxEnv,
      message: `${sandboxEnv} is no longer read (sandbox-podman env): ${migrate}`,
    })
  }
  if (isJsonConfig(configPath) && fs.existsSync(configPath)) {
    out.push({
      file: configPath,
      message: `${configPath}: JSON config files are deprecated (still read): ${migrate.replace('move it into the config file', 'convert it to YAML')}`,
    })
  }
  return out
}
