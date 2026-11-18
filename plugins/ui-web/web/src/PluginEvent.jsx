/**
 * Hosts a browser module contributed by another plugin for an event kind (docs/UI_CONTRACT.md).
 *
 * Example (the plugin's module):
 *   export function mount(host, ctx) {   // ctx = { event, session }
 *     host.textContent = ctx.event.kind
 *     return { update(ctx) {}, destroy() {} }
 *   }
 */
import { useEffect, useRef } from 'react'

/**
 * Mount, update and destroy the plugin's renderer for one event.
 *
 * @param {{m: {kind: string, event: object}, renderers: Object<string, object>, session: string}} props
 */
export default function PluginEvent({ m, renderers, session }) {
  const ref = useRef(null)
  const inst = useRef(null)
  useEffect(() => {
    const mod = renderers[m.kind]
    if (!mod || !ref.current) {
      return
    }
    const ctx = { event: m.event, session }
    if (!inst.current) {
      inst.current = mod.mount(ref.current, ctx)
    } else {
      inst.current.update?.(ctx)
    }
  }, [m, renderers, session])
  useEffect(
    () => () => {
      inst.current?.destroy?.()
      inst.current = null
    },
    [],
  )
  return <div ref={ref} className="plugin-event" />
}
