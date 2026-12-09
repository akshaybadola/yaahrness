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

/** A settings field (from a plugin manifest's `settings.fields` or `settings.env`). */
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
  group?: string
  /** how a saved value takes effect; none = after a restart */
  apply?: 'live' | 'sandbox'
  [k: string]: unknown
}
