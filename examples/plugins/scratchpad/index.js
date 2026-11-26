/**
 * scratchpad: the smallest complete example of a plugin panel. It contributes a side-pane panel and
 * a composer button that opens it; everything else happens in the browser module (ui/panel.js).
 *
 * Example:
 *   enable "scratchpad" -> a 📝 button above the message box opens the Scratchpad tab
 */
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
      icon: '📝',
      module: 'panel.js',
    })
    k.contribute('ui.toolbar', {
      id: 'scratchpad',
      title: 'Open the scratchpad',
      label: 'Notes',
      icon: '📝',
      panel: 'scratchpad',
    })
  },
}
