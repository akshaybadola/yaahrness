// Route table helpers shared by the kernel and its core routes.
export const newRecord = () => ({ tools: [], routes: [], provides: [], uses: [], subscribes: [], emits: [], policies: [], context: [], contributes: [], lifecycle: [], logKinds: [] })

export function compileRoute(method, pattern, handler, auth, plugin = 'kernel') {
  const keys = []
  const re = new RegExp('^' + pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/:([A-Za-z_]+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '/?$')
  return { method: method.toUpperCase(), re, keys, handler, auth, plugin, pattern }
}
