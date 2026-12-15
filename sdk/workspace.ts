/**
 * Helpers for plugins that take a layer from the workspace plugin (docs/PLUGIN_CONTRACT.md,
 * "Workspaces"): the one definition of which layer wins, and a plugin's own version.
 *
 * Precedence, lowest first: the plugin's global config, the chat's workspace section, the chat's
 * own event when it is newer than the chat's last `workspace.select`. A chat that never
 * customises anything follows its workspace live; selecting the workspace again resets the chat.
 *
 * Example:
 *   const w = layer(k.log.latest(session, 'sandbox-files.rules'), ws.resolve(session, 'sandbox-files'))
 *   w.from      // 'chat' | 'workspace' | 'none'
 *   w.value     // the chat's payload, the workspace's section, or undefined
 */
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { WorkspaceResolved } from './services.ts'

/** Which layer decides, and its value (`undefined` for "none": use the global config). */
export interface Layer<T> {
  from: 'chat' | 'workspace' | 'none'
  value: T | undefined
  /** workspace id when `from` is 'workspace' */
  workspace?: string
}

/**
 * Pick the layer for one setting.
 *
 * @param chat  the chat's newest event of the plugin's own kind (`seq`, `payload`), or null
 * @param ws    `workspace.resolve(session, plugin)`, or null
 */
export function layer<T>(
  chat: { seq: number; payload: T } | null | undefined,
  ws: WorkspaceResolved<T> | null | undefined,
): Layer<T> {
  if (chat && (!ws || chat.seq > ws.since)) {
    return { from: 'chat', value: chat.payload }
  }
  if (ws) {
    return { from: 'workspace', value: ws.value, workspace: ws.id }
  }
  return { from: 'none', value: undefined }
}

/**
 * The `version` of the `plugin.json` next to a plugin's entry file.
 *
 * Example: ownVersion(import.meta.url)   // '1.2.0'
 */
export function ownVersion(entryUrl: string): string {
  const file = new URL('./plugin.json', entryUrl)
  return String(
    (JSON.parse(fs.readFileSync(fileURLToPath(file), 'utf8')) as { version?: unknown }).version,
  )
}
