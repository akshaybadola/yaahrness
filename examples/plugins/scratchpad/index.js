/**
 * scratchpad: the smallest complete example of a plugin panel. It contributes a side-pane panel and
 * a composer button that opens it; everything else happens in the browser module (ui/panel.js).
 *
 * Example:
 *   enable "scratchpad" -> a 📝 button above the message box opens the Scratchpad tab
 */
/** Inline SVG icon (drawn in currentColor; emoji need an emoji font). */
const NOTE_ICON =
  '<svg viewBox="0 0 24 24"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>'

export default {
  /**
   * Plugin entry point.
   *
   * @param {object} k  kernel API object
   */
  setup(k) {
    k.assets('ui')
    k.contribute('ui.panel', {
      id: 'scratchpad',
      title: 'Scratchpad',
      icon: NOTE_ICON,
      module: 'panel.js',
    })
    k.contribute('ui.toolbar', {
      id: 'scratchpad',
      title: 'Open the scratchpad',
      label: 'Notes',
      icon: NOTE_ICON,
      panel: 'scratchpad',
    })
  },
}
