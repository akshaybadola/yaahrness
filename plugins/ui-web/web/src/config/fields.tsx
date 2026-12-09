/**
 * Typed field editors for the configuration editor. A field comes from a plugin manifest
 * (`settings.fields` / `settings.env`, docs/PLUGIN_CONTRACT.md) or is a kernel option;
 * `editors[type]` renders it.
 * `undefined` means "unset" (the plugin's default applies). Add a type by adding an editor here.
 *
 * Example:
 *   <FieldEditor field={{ key: 'cpus', type: 'number', min: 0.5 }} value={2} onChange={setValue} />
 */
import { useEffect, useState } from 'react'
import type { ComponentType, ReactNode } from 'react'
import { own } from '../util.ts'
import type { Field } from './view.ts'

/* eslint-disable @typescript-eslint/no-explicit-any -- a field's value is whatever its type
   holds (or what the config file had: editors check what they show) */

/** What every editor gets: the field, its value (undefined = unset) and the setter. */
interface EditorProps {
  field: Field
  value: any
  onChange: (v: any) => void
  /** secrets: the masked value the server sent */
  masked?: string | undefined
}

/** Placeholder text for an unset value. */
const ph = (f: Field) => f.placeholder ?? (f.default !== undefined ? String(f.default) : 'default')

/** Free text, one line. */
function StringEditor({ field, value, onChange }: EditorProps) {
  return (
    <input
      type="text"
      value={value ?? ''}
      placeholder={ph(field)}
      onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value)}
    />
  )
}

/** Multi-line text. */
function TextEditor({ field, value, onChange }: EditorProps) {
  return (
    <textarea
      rows={3}
      value={value ?? ''}
      placeholder={ph(field)}
      onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value)}
    />
  )
}

/**
 * A secret: the server only sends a masked value, so the input starts empty and typing replaces
 * it. `masked` is shown as the placeholder.
 */
function SecretEditor({ field, value, onChange, masked }: EditorProps) {
  return (
    <input
      type="password"
      autoComplete="new-password"
      value={value ?? ''}
      placeholder={masked ? `${masked} (set; type to replace)` : ph(field)}
      onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value)}
    />
  )
}

/** A number (integer or decimal) with min/max. */
function NumberEditor({ field, value, onChange }: EditorProps) {
  const [text, setText] = useState(value ?? '')
  useEffect(() => setText(value ?? ''), [value])
  return (
    <input
      type="number"
      step={field.type === 'integer' ? 1 : 'any'}
      min={field.min ?? undefined}
      max={field.max ?? undefined}
      value={text}
      placeholder={ph(field)}
      onChange={(e) => {
        setText(e.target.value)
        const n = Number(e.target.value)
        onChange(e.target.value === '' || Number.isNaN(n) ? undefined : n)
      }}
    />
  )
}

/** true / false / unset. */
function BooleanEditor({ field, value, onChange }: EditorProps) {
  const v = value === true ? 'true' : value === false ? 'false' : ''
  return (
    <select
      value={v}
      onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value === 'true')}
    >
      <option value="">
        {field.default !== undefined ? `default (${field.default ? 'on' : 'off'})` : 'default'}
      </option>
      <option value="true">on</option>
      <option value="false">off</option>
    </select>
  )
}

/** One of `values`. */
function EnumEditor({ field, value, onChange }: EditorProps) {
  return (
    <select
      value={value ?? ''}
      onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value)}
    >
      <option value="">
        {field.default !== undefined ? `default (${String(field.default)})` : 'default'}
      </option>
      {(field.values || []).map((v) => (
        <option key={String(v)} value={String(v)}>
          {String(v)}
        </option>
      ))}
    </select>
  )
}

/**
 * A list of words (a comma-separated string or a list in the file), edited as removable chips plus
 * an input; written back as a list.
 */
function CsvEditor({ field, value, onChange }: EditorProps) {
  const items: string[] = (
    Array.isArray(value) ? value.map(String) : String(value || '').split(',')
  )
    .map((s) => s.trim())
    .filter(Boolean)
  const [draft, setDraft] = useState('')
  /** Write the chip list back. */
  const set = (list: string[]) => onChange(list.length ? list : undefined)
  /** Turn the draft into chips. */
  const add = () => {
    const more = draft
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    if (more.length) {
      set([...items, ...more.filter((m) => !items.includes(m))])
    }
    setDraft('')
  }
  return (
    <div className="chips">
      {items.map((it) => (
        <span key={it} className="chip">
          {it}
          <button type="button" title="Remove" onClick={() => set(items.filter((x) => x !== it))}>
            ×
          </button>
        </span>
      ))}
      <input
        value={draft}
        placeholder={items.length ? 'add…' : ph(field)}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={add}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ',') {
            e.preventDefault()
            add()
          }
        }}
      />
    </div>
  )
}

/** A list of items (each edited with the item's editor). */
function ListEditor({ field, value, onChange }: EditorProps) {
  const items: unknown[] = Array.isArray(value) ? value : []
  const item: Field = { type: 'json', ...(field.item || {}), key: '' }
  /** A fresh item for "+ Add". */
  const blank = () =>
    item.type === 'object'
      ? {}
      : item.type === 'boolean'
        ? false
        : item.type === 'integer' || item.type === 'number'
          ? 0
          : ''
  /** Write the list back (an empty list unsets the field). */
  const set = (list: unknown[]) => onChange(list.length ? list : undefined)
  return (
    <div className="list-ed">
      {items.map((it, i) => (
        <div key={i} className={`list-row ${item.type === 'object' ? 'obj' : ''}`}>
          <div className="grow">
            <FieldEditor
              field={item}
              value={it}
              bare
              onChange={(v) => set(items.map((x, j) => (j === i ? v : x)))}
            />
          </div>
          <button
            type="button"
            className="ghost"
            title="Up"
            disabled={!i}
            onClick={() =>
              set(items.map((x, j) => (j === i - 1 ? items[i] : j === i ? items[i - 1] : x)))
            }
          >
            ↑
          </button>
          <button
            type="button"
            className="ghost"
            title="Remove"
            onClick={() => set(items.filter((_, j) => j !== i))}
          >
            ✕
          </button>
        </div>
      ))}
      {!items.length && (
        <div className="hint">
          None yet.
          {item.type === 'object' &&
            ` Each entry: ${(item.fields || [])
              .map((s) => `${s.label || s.key}${s.placeholder ? ` (e.g. ${s.placeholder})` : ''}`)
              .join(', ')}.`}
        </div>
      )}
      <button type="button" className="ghost small" onClick={() => set([...items, blank()])}>
        + Add
      </button>
    </div>
  )
}

/** An object with sub-fields. */
function ObjectEditor({ field, value, onChange }: EditorProps) {
  const v: Record<string, unknown> = value && typeof value === 'object' ? value : {}
  return (
    <div className="obj-ed">
      {(field.fields || []).map((sub) => (
        <FieldEditor
          key={sub.key}
          field={sub}
          value={v[sub.key]}
          inline
          onChange={(x) => {
            const next = { ...v }
            if (x === undefined) {
              delete next[sub.key]
            } else {
              next[sub.key] = x
            }
            onChange(next)
          }}
        />
      ))}
    </div>
  )
}

/** Any JSON value, as text (parsed on every change; invalid text is flagged and not applied). */
function JsonEditor({ field, value, onChange }: EditorProps) {
  const show = (v: unknown) => (v === undefined ? '' : JSON.stringify(v, null, 1))
  const [text, setText] = useState(show(value))
  const [bad, setBad] = useState('')
  useEffect(() => {
    setText(show(value))
    setBad('')
  }, [JSON.stringify(value)])
  return (
    <>
      <textarea
        className={`mono ${bad ? 'invalid' : ''}`}
        rows={Math.min(8, Math.max(2, text.split('\n').length))}
        value={text}
        placeholder={field.placeholder || 'JSON'}
        onChange={(e) => {
          setText(e.target.value)
          if (!e.target.value.trim()) {
            setBad('')
            return onChange(undefined)
          }
          try {
            const v = JSON.parse(e.target.value)
            setBad('')
            onChange(v)
          } catch (err) {
            setBad((err as Error).message)
          }
        }}
      />
      {bad && <div className="field-err">Invalid JSON: {bad}</div>}
    </>
  )
}

/** Editors by field type (unknown types fall back to JSON). */
export const editors: Record<string, ComponentType<EditorProps>> = {
  string: StringEditor,
  text: TextEditor,
  secret: SecretEditor,
  integer: NumberEditor,
  number: NumberEditor,
  boolean: BooleanEditor,
  enum: EnumEditor,
  csv: CsvEditor,
  list: ListEditor,
  object: ObjectEditor,
  json: JsonEditor,
}

/**
 * One field: label, editor, help text, an "unset" button and an error line.
 */
export function FieldEditor({
  field,
  value,
  onChange,
  error,
  bare,
  inline,
  masked,
  extra,
  locked,
  meta,
}: EditorProps & {
  error?: string | undefined
  /** the editor alone (list items) */
  bare?: boolean
  /** a sub-field of an object: no reset button, no key */
  inline?: boolean
  /** shown next to the label (a badge) */
  extra?: ReactNode
  /** why it cannot be edited here (e.g. a shell variable overrides it); disables the editor */
  locked?: string | undefined
  /** a line under the help (where the file holds it, its shell variable) */
  meta?: ReactNode
}) {
  const E = own(editors, field.type) || JsonEditor
  let editor = <E field={field} value={value} onChange={onChange} masked={masked} />
  if (field.handEdit || locked) {
    // handEdit: it picks programs to run, the kernel refuses to write it (docs/SECURITY.md, A)
    editor = (
      <fieldset
        disabled
        className="hand-edit"
        title={locked || 'Edit the config file by hand to change this'}
      >
        {editor}
      </fieldset>
    )
  }
  if (bare) {
    return editor
  }
  const label = field.label || field.key
  return (
    <div className={`field ${inline ? 'inline' : ''} ${error ? 'has-err' : ''}`}>
      <div className="field-head">
        <span className="field-label" title={field.key}>
          {label}
          {field.required ? ' *' : ''}
        </span>
        {label !== field.key && !inline && !meta && <code className="field-key">{field.key}</code>}
        <span className="spacer" />
        {extra}
        {value !== undefined && !inline && !field.handEdit && (
          <button
            type="button"
            className="link"
            title="Back to the default"
            onClick={() => onChange(undefined)}
          >
            reset
          </button>
        )}
      </div>
      {editor}
      {field.help && <div className="hint">{field.help}</div>}
      {meta}
      {field.handEdit && (
        <div className="hint">
          Read-only here: it decides which programs run. Edit the file by hand.
        </div>
      )}
      {error && <div className="field-err">{error}</div>}
    </div>
  )
}
