/**
 * Environment variables the harness reads that are not user configuration: set by the harness for
 * its own child processes, by test tooling, or by the OS. tests/env-declared.test.mjs and
 * tests/options-coverage.test.mjs accept these without a declaration.
 *
 * Example:
 *   import { INTERNAL } from './env-internal.mjs'
 *   INTERNAL.has('HARNESS_PLUGIN_ID') // true
 */

/** Read by the code but not user configuration: set by the harness itself, or the OS. */
export const INTERNAL = new Set([
  'HOME',
  'PATH',
  'LANG',
  'HARNESS_HOST_GROUP', // kernel → plugin host processes
  'HARNESS_NET_SOCKET', // kernel → plugin host processes: the egress proxy socket bound into the sandbox
  'HARNESS_PLUGIN_ID', // kernel → process plugins
  'HARNESS_CAPS_DUMP', // capability test tooling
  'HARNESS_ENV_FILE', // where the old env file was: read by npm run config:migrate only
  'CHROME', // the Chrome that scripts/me-browser-check.mjs drives (a dev script, not the harness)
  // sandbox-egress → its proxy child process
  'EGRESS_ALLOW_FILE',
  'EGRESS_HOST',
  'EGRESS_PORT',
  'EGRESS_PORTS',
  'EGRESS_SECRET',
  'EGRESS_TEST_ALLOW_PRIVATE',
])
