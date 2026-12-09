/**
 * Test fixture: reports its config and the DEMO_* environment, to check that configuration edits
 * reach a plugin after a restart.
 *
 * Example:
 *   GET /api/settings-demo/state  ->  {config: {...}, model: "gpt-x", endpoint: "http://e"}
 */
import type { Plugin, PluginApi } from '../../../../sdk/types.ts'

const plugin: Plugin = {
  /** Register the state route. */
  setup(k: PluginApi) {
    // defaults merged with the saved config: what "Edit as JSON" starts from
    k.settings.effective(() => ({ count: 1, mode: 'a', limits: { max: 5 }, ...k.config }))
    let live: Record<string, unknown> | null = null // config handed to settings.onChange (fields with apply: live|sandbox)
    k.settings.onChange((config) => {
      live = config
    })
    k.http.route('GET', '/state', (req, res) => {
      res.setHeader('Content-Type', 'application/json')
      res.end(
        JSON.stringify({
          config: k.config,
          live,
          model: k.env('DEMO_MODEL') || null,
          endpoint: k.env('DEMO_ENDPOINT') || null,
        }),
      )
    })
  },
}

export default plugin
