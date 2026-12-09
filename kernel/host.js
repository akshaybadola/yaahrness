/**
 * Kernel host: owns the running kernel so it can be restarted in-process after configuration
 * changes (harness.config.json or the env file). serve.js and the Vite middleware talk to the host;
 * requests that arrive during a restart wait for the new kernel.
 *
 * Example:
 *   const host = await createHost({ root: process.cwd() })
 *   app.use('/api', host.handler)
 *   await host.restart()       // stop plugins, re-read env file + config, start again
 */
import path from 'node:path'
import fs from 'node:fs'
import { createKernel } from './index.js'
import { applyEnvFile, resolveLocations } from './settings.ts'
import { env } from './util.ts'
import { readConfig } from './configfile.js'
import { createAuth } from './auth.ts'

/**
 * Create the host and start the first kernel.
 *
 * @param {{root?: string, home?: string}} [options]
 * @returns {Promise<object>}  `{kernel, handler, rootHandlers, restart(), stop(), restartNeeded}`
 */
export async function createHost({ root = process.cwd(), home } = {}) {
  root = path.resolve(root)
  home = path.resolve(home || env('HARNESS_HOME') || path.join(root, 'harness-data'))
  let ready = null
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })

  const host = {
    /** Sign-in state (token file in the home); kept across in-process restarts. */
    auth: createAuth({ home, warn: (line) => console.warn(`harness: ${line}`) }),
    /** Ports the server listens on (registered by serve.js / the Vite plugin; never proxied to). */
    ports: new Set(),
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
     *
     * @returns {Promise<object>}  the new kernel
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
     *
     * @param {string} base  e.g. "http://127.0.0.1:8787"
     * @returns {string}
     */
    listening(base) {
      const port = Number(new URL(base).port) || 80
      host.ports.add(port)
      return host.auth.loginUrl(base)
    },

    /** Stop the current kernel. */
    async stop() {
      await host.kernel?.stop()
    },

    /** Connect-style handler that always reaches the current kernel. */
    handler: async (req, res, next) => {
      if (host.restarting) {
        await ready
      }
      try {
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
