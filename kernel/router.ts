/**
 * Route table helpers shared by the kernel and its core routes.
 *
 * Example:
 *   const route = compileRoute('GET', '/sessions/:id', handler)
 *   route.re.exec('/sessions/abc')   // match; route.keys === ['id']
 *   newRecord().tools                // [] (what a plugin registered, filled in by the kernel)
 */

/** What one plugin uses and registers. */
export interface UsageRecord {
  tools: string[]
  routes: string[]
  provides: string[]
  uses: string[]
  subscribes: string[]
  emits: string[]
  policies: string[]
  context: string[]
  contributes: string[]
  lifecycle: string[]
  logKinds: string[]
  userEvents: string[]
}

/** A compiled route: method, path pattern, parameter names, handler. */
export interface Route {
  method: string
  re: RegExp
  keys: string[]
  handler: (...args: any[]) => unknown
  auth: string | undefined
  plugin: string
  pattern: string
}

/**
 * Create an empty record of what one plugin uses/registers (shown by GET /hello and checked
 * against each plugin's README by the docs test).
 */
export function newRecord(): UsageRecord {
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
 */
export function compileRoute(
  method: string,
  pattern: string,
  handler: (...args: any[]) => unknown,
  auth?: string,
  plugin: string = 'kernel',
): Route {
  const keys: string[] = []
  const source = pattern
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/:([A-Za-z_]+)/g, (_match: string, key: string) => {
      keys.push(key)
      return '([^/]+)'
    })
  const re = new RegExp(`^${source}/?$`)
  return { method: method.toUpperCase(), re, keys, handler, auth, plugin, pattern }
}
