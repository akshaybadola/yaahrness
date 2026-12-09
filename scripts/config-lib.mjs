/**
 * Shared by the config scripts (config-migrate, config-get, config-example): the project's config
 * file as the server would find it, the plugin manifests in its plugin folders, and every option
 * (kernel/options.ts) with its place in the file and its shell variable.
 *
 * Example:
 *   import { project, effective } from './config-lib.mjs'
 *   const p = project()                    // { root, home, configPath, config, manifests, options }
 *   effective(p, 'SANDBOX_BASE_IMAGE')     // shell, else config file, else default ('' when unset)
 */
import path from 'node:path'
import { discover } from '../kernel/plugins.ts'
import { readConfig } from '../kernel/configfile.ts'
import { getPath, resolveLocations } from '../kernel/settings.ts'
import { envString, optionsOf, shellValue } from '../kernel/options.ts'

/**
 * The project in `root`: config file, manifests (plugins/ and the config's pluginDirs) and options.
 */
export function project(root = process.cwd()) {
  root = path.resolve(root)
  const home = path.resolve(process.env.HARNESS_HOME || path.join(root, 'harness-data'))
  const where = resolveLocations(root, home)
  const configPath = where.config.path
  const config = readConfig(configPath, {})
  const dirs = [
    path.join(root, 'plugins'),
    ...(config.pluginDirs || []).map((d) => path.resolve(root, d)),
  ]
  const manifests = [...discover(dirs).entries()]
    .filter(([key, m]) => !key.startsWith('!') && !('error' in m))
    .map(([, m]) => m)
  return { root, home, where, configPath, config, manifests, options: optionsOf(manifests) }
}

/**
 * An option's value in effect, by variable name: the shell, else the config file, else the
 * declared default; '' when none. Undeclared names: the shell, else the file's `env:` section.
 */
export function effective(p, name) {
  const shell = shellValue(name)
  if (shell !== undefined) {
    return shell
  }
  const o = p.options.find((x) => x.name === name)
  if (!o) {
    return envString(p.config.env?.[name])
  }
  const v = o.shellOnly ? undefined : getPath(p.config, o.path.join('.'))
  return envString(v ?? o.field.default ?? '')
}
