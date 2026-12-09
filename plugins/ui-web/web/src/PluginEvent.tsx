/**
 * A chat block drawn by another plugin's `ui.renderer` module for an event kind
 * (docs/UI_CONTRACT.md). `ctx` = {event, related, session, api}: `related` are later events grouped
 * onto this one by the module's `foldKey` (e.g. the answer to a question).
 *
 * Example (the plugin's module):
 *   export function mount(host, ctx) {
 *     host.textContent = ctx.event.kind
 *     return { update(ctx) {}, destroy() {} }
 *   }
 */
import { useContext, useMemo } from 'react'
import { ExtContext } from './extensions.ts'
import Mount from './Mount.tsx'
import type { PluginMsg } from './types.ts'
/** The block of one plugin event (nothing when no renderer is loaded for its kind). */
export default function PluginEvent({ m, session }: { m: PluginMsg; session: string | null }) {
  const ext = useContext(ExtContext)
  const mod = ext.renderers[m.kind]?.mod
  const api = useMemo(() => ext.makeApi(session), [ext, session])
  const ctx = useMemo(
    () => ({ event: m.event, related: m.related || [], session, api }),
    [m.event, m.related, session, api],
  )
  return mod ? <Mount mod={mod} ctx={ctx} /> : null
}
