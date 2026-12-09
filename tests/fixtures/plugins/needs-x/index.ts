/**
 * Test fixture: a plugin that requires a service nobody provides, so it must fail to load.
 *
 * Example:
 *   boot({ plugins: ['needs-x'] })   // status "failed": requires service "x"
 */
import type { Plugin } from '../../../../sdk/types.ts'

const plugin: Plugin = {
  /** Does nothing: the interesting part is its manifest, which requires a missing service. */
  setup() {},
}

export default plugin
