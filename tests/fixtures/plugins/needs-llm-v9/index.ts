/**
 * Test fixture: never loads (its required llm version is not provided).
 *
 * Example: enabled with fake-llm -> status "failed", error 'requires service "llm" >=9 …'
 */
import type { Plugin } from '../../../../sdk/types.ts'

const plugin: Plugin = {
  /** Nothing to set up. */
  setup() {},
}

export default plugin
