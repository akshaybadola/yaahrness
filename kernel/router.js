/**
 * Route table helpers shared by the kernel and its core routes.
 *
 * Example:
 *   const route = compileRoute('GET', '/sessions/:id', handler)
 *   route.re.exec('/sessions/abc')   // match; route.keys === ['id']
 *   newRecord().tools                // [] (what a plugin registered, filled in by the kernel)
 */

/**
 * Create an empty record of what one plugin uses/registers (shown by GET /hello and checked
 * against each plugin's README by the docs test).
 *
 * @returns {{tools: string[], routes: string[], provides: string[], uses: string[], subscribes: string[],
 *   emits: string[], policies: string[], context: string[], contributes: string[], lifecycle: string[],
 *   userEvents: string[],
 *   logKinds: string[]}}
 */
export function newRecord() {
  return {
    tools: [],
    routes: [],
    provides: [],
    uses: [],
    subscribes: [],
    emits: [],
    policies: [],
    context: [],
    contributes: [],
    lifecycle: [],
    logKinds: [],
    userEvents: [],
  }
}

/**
 * Turn a pattern like `/sessions/:id` into a matcher.
 *
 * @param {string} method  HTTP method
 * @param {string} pattern  path with `:name` parameters
 * @param {Function} handler  `(req, res, ctx) => any`
 * @param {'none'|'token'|'query'} [auth]  default: none for GET, token otherwise
 * @param {string} [plugin]  owner, for diagnostics
 * @returns {{method: string, re: RegExp, keys: string[], handler: Function, auth: string|undefined,
 *   plugin: string, pattern: string}}
 */
export function compileRoute(method, pattern, handler, auth, plugin = 'kernel') {
  const keys = []
  const source = pattern
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/:([A-Za-z_]+)/g, (_match, key) => {
      keys.push(key)
      return '([^/]+)'
    })
  const re = new RegExp(`^${source}/?$`)
  return { method: method.toUpperCase(), re, keys, handler, auth, plugin, pattern }
}
