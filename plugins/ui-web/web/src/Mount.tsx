/**
 * Hosts a plugin's browser module (docs/UI_CONTRACT.md): calls `mount(host, ctx)` once, `update(ctx)`
 * whenever ctx changes, `destroy()` on unmount. A module that throws shows a one-line error instead
 * of breaking the chat.
 *
 * Example:
 *   <Mount mod={ext.renderers['x.egress'].mod} ctx={{ event, related: [], session, api }} />
 */
import { useEffect, useRef, useState } from 'react'
import type { Mounted } from '../../../../sdk/ui.ts'
import type { UiModule } from './types.ts'

/* eslint-disable @typescript-eslint/no-explicit-any -- each extension point has its own ctx */

interface Props {
  mod: UiModule | undefined
  ctx: any
  className?: string
}
/** A host element for the module, plus a one-line error if it threw. */
export default function Mount({ mod, ctx, className = 'plugin-event' }: Props) {
  const ref = useRef<HTMLDivElement>(null)
  const inst = useRef<Mounted<unknown> | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!mod?.mount || !ref.current) {
      return
    }
    try {
      if (!inst.current) {
        inst.current = mod.mount(ref.current, ctx) || {}
      } else {
        inst.current.update?.(ctx)
      }
    } catch (e) {
      console.warn('plugin module failed', e)
      setError((e as Error)?.message || String(e))
    }
  }, [mod, ctx])
  useEffect(
    () => () => {
      try {
        inst.current?.destroy?.()
      } catch (e) {
        console.warn('plugin module destroy failed', e)
      }
      inst.current = null
    },
    [],
  )
  return (
    <>
      <div ref={ref} className={className} />
      {error && <div className="plugin-error">UI module error: {error}</div>}
    </>
  )
}
