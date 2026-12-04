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
import { applyEnvFile, resolveLocations } from './settings.js'
import { env } from './util.js'
import { readConfig } from './configfile.js'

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

  const host = {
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
     * Stop every plugin and start a fresh kernel (new API token; clients reload).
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

    /** Stop the current kernel. */
    async stop() {
      await host.kernel?.stop()
    },

    /** Connect-style handler that always reaches the current kernel. */
    handler: async (req, res, next) => {
      if (host.restarting) {
        await ready
      }
      return host.kernel.handler(req, res, next)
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
