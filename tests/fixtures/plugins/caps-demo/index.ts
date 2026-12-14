/**
 * Test fixture for capability checks: a tool that tries an allowed or a forbidden `k` call.
 *
 * Example:
 *   dispatch caps_try {what: "append-own"}   -> ok
 *   dispatch caps_try {what: "append-other"} -> 'capability "events.append" (undeclaredkind) not declared'
 */
import type { Plugin, PluginApi, ToolContext } from '../../../../sdk/types.ts'

const plugin: Plugin = {
  /** Register caps_try. */
  setup(k: PluginApi) {
    k.tools.register({
      name: 'caps_try',
      description: 'Try one kernel call',
      parameters: { type: 'object', properties: { what: { type: 'string' } } },
      /** Run the requested call and report the outcome. */
      run: (args: { what: string }, ctx: ToolContext) => {
        const tries: Record<string, () => unknown> = {
          'append-own': () => k.log.append(ctx.session, 'caps-demo.note', {}),
          'append-other': () => k.log.append(ctx.session, 'undeclaredkind', {}),
          secret: () => k.env('CAPS_DEMO_KEY'),
          'secret-other': () => k.env('OTHER_KEY'),
          route: () => k.http.route('GET', '/x', () => {}),
        }
        try {
          const v = tries[args.what]?.()
          return `ok ${typeof v === 'string' ? v : ''}`.trim()
        } catch (e) {
          return { isError: true, content: (e as Error).message }
        }
      },
    })
  },
}

export default plugin
