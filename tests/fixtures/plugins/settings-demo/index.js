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
    k.http.route('GET', '/state', (req, res) => {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ config: k.config, model: process.env.DEMO_MODEL || null }))
    })
  },
}
