/**
 * `/sh <command>` (ui.command): runs the code-exec `bash` tool in this chat's sandbox through the
 * sandbox-console plugin (a dispatched call, logged in the chat like the agent's own) and shows the
 * output in the composer panel. It never reaches the model as a message.
 *
 * Example:
 *   /sh ls -la
 *   /sh pip list | grep numpy
 */

import type { CommandCtx } from '../../../sdk/ui.ts'

/** Run the command. */
export async function run({ rest, api, ui }: CommandCtx): Promise<void> {
  if (!api.session) {
    throw new Error("open a chat first: /sh runs in that chat's sandbox")
  }
  const r = await api.fetch(`/api/sandbox-console/sh?session=${encodeURIComponent(api.session)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session: api.session, cmd: rest }),
  })
  const j = await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }))
  const text = j.ok
    ? typeof j.result === 'string'
      ? j.result
      : JSON.stringify(j.result, null, 2)
    : j.error || 'failed'
  const fence = text.includes('```') ? '````' : '```'
  ui.show(`${fence}\n${text}\n${fence}`, { title: `/sh ${rest.slice(0, 60)}` })
}
