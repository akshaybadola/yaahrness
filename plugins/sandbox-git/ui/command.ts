/**
 * `/repos` slash command (ui.command): opens the "Data & repos" panel.
 *
 * Example:
 *   /repos        opens the panel
 */

import type { CommandCtx } from '../../../sdk/ui.ts'

/** Open the panel. */
export function run({ api }: CommandCtx): void {
  api.openPanel('sandbox-git', {})
}
