/**
 * Test fixture: accepts UI-posted events of kind `user-kinds.vote` (payload `{value: 1 | -1}`).
 *
 * Example:
 *   POST /api/sessions/<id>/events {"kind":"user-kinds.vote","payload":{"value":1}}  -> {seq}
 */
import type { Plugin, PluginApi } from '../../../../sdk/types.ts'

const plugin: Plugin = {
  /** Register the accepted kind with a validator. */
  setup(k: PluginApi) {
    k.events.acceptUser('user-kinds.vote', {
      /** Accept only +1 / -1. */
      validate(p: { value?: unknown }) {
        if (p.value !== 1 && p.value !== -1) {
          throw new Error('value must be 1 or -1')
        }
      },
    })
  },
}

export default plugin
