/**
 * `/repos` slash command (ui.command): opens the "Data & repos" panel.
 *
 * Example:
 *   /repos        opens the panel
 */

/** Open the panel. */
export function run({ api }) {
  api.openPanel('sandbox-git', {})
}
