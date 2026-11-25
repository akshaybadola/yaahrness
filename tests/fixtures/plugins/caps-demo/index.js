/**
 * Test fixture for capability checks: a tool that tries an allowed or a forbidden `k` call.
 *
 * Example:
 *   dispatch caps_try {what: "append-own"}   -> ok
 *   dispatch caps_try {what: "append-other"} -> 'capability "events.append" (other.kind) not declared'
 */
export default {
  /** Register caps_try. */
  setup(k) {
    k.tools.register({
      name: 'caps_try',
      description: 'Try one kernel call',
      parameters: { type: 'object', properties: { what: { type: 'string' } } },
      /** Run the requested call and report the outcome. */
      run: (args, ctx) => {
        const tries = {
          'append-own': () => k.log.append(ctx.session, 'caps-demo.note', {}),
          'append-other': () => k.log.append(ctx.session, 'other.kind', {}),
          secret: () => k.env('CAPS_DEMO_KEY'),
          'secret-other': () => k.env('OTHER_KEY'),
          route: () => k.http.route('GET', '/x', () => {}),
        }
        try {
          const v = tries[args.what]()
          return `ok ${typeof v === 'string' ? v : ''}`.trim()
        } catch (e) {
          return { isError: true, content: e.message }
        }
      },
    })
  },
}
