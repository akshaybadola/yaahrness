/**
 * Test fixture: reports its config and the DEMO_* environment, to check that configuration edits
 * reach a plugin after a restart.
 *
 * Example:
 *   GET /api/settings-demo/state  ->  {config: {...}, model: "gpt-x"}
 */
export default {
  /** Register the state route. */
  setup(k) {
    // defaults merged with the saved config: what "Edit as JSON" starts from
    k.settings.effective(() => ({ count: 1, mode: 'a', limits: { max: 5 }, ...k.config }))
    k.http.route('GET', '/state', (req, res) => {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ config: k.config, model: process.env.DEMO_MODEL || null }))
    })
  },
}
