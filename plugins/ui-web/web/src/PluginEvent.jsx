import { useEffect, useRef } from 'react'

// Hosts a browser module contributed by another plugin for an event kind (docs/UI_CONTRACT.md):
//   export function mount(host, ctx) -> { update(ctx), destroy() }
export default function PluginEvent({ m, renderers, session }) {
  const ref = useRef(null)
  const inst = useRef(null)
  useEffect(() => {
    const mod = renderers[m.kind]
    if (!mod || !ref.current) return
    const ctx = { event: m.event, session }
    if (!inst.current) inst.current = mod.mount(ref.current, ctx)
    else inst.current.update?.(ctx)
  }, [m, renderers, session])
  useEffect(() => () => { inst.current?.destroy?.(); inst.current = null }, [])
  return <div ref={ref} className="plugin-event" />
}
