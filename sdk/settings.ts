/**
 * The settings field schema: what a plugin manifest declares in `settings.fields` /
 * `settings.env` (docs/PLUGIN_CONTRACT.md). Type-only and free of Node imports, so the kernel
 * (kernel/settings.ts validates values against it) and ui-web's config editor (renders an editor
 * per type) share one definition.
 *
 * Example:
 *   import type { Field } from '../sdk/settings.ts'
 *   const cpus: Field = { key: 'cpus', type: 'number', min: 0.5, apply: 'sandbox' }
 */

/** A settings field (a plugin manifest's `settings.fields` / `settings.env`, a kernel option). */
export interface Field {
  /** may be a dot path ("limits.judge") */
  key: string
  /** string, text, secret, integer, number, boolean, enum, csv, list, object, json (default) */
  type?: string
  label?: string
  help?: string
  default?: unknown
  /** enum choices */
  values?: unknown[]
  min?: number | null
  max?: number | null
  /** list: the field of each item (no key) */
  item?: Partial<Field>
  /** object: its sub-fields */
  fields?: Field[]
  placeholder?: string | undefined
  required?: boolean
  /** it picks programs to run: the API refuses to write it (edit the file by hand) */
  handEdit?: boolean
  /** the group (a box) it is shown in, within its Config tab section or plugin card */
  group?: string
  /** the shell variable that overrides it (the kernel applies it; default < file < shell) */
  env?: string
  /** the shell variable is in other units: its number is multiplied by this (minutes: 60000) */
  envScale?: number
  /** kernel options only: the Config tab section (a plugin names one in `settings.section`) */
  section?: string
  /**
   * object/json fields: paths inside the value that hold secrets, masked like a `secret` field.
   * `*` stands for any one key ("*.key" = the `key` of every entry of a map).
   */
  secretKeys?: string[]
  /** how a saved value takes effect; none = after a restart */
  apply?: 'live' | 'sandbox'
  [k: string]: unknown
}
