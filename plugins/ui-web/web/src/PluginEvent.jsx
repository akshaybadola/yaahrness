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
import { ExtContext } from './extensions.js'
import Mount from './Mount.jsx'

/**
 * @param {{m: {kind: string, event: object, related?: object[]}, session: string}} props
 */
export default function PluginEvent({ m, session }) {
  const ext = useContext(ExtContext)
  const mod = ext.renderers[m.kind]?.mod
  const api = useMemo(() => ext.makeApi(session), [ext, session])
  const ctx = useMemo(
    () => ({ event: m.event, related: m.related || [], session, api }),
    [m.event, m.related, session, api],
  )
  return mod ? <Mount mod={mod} ctx={ctx} /> : null
}
