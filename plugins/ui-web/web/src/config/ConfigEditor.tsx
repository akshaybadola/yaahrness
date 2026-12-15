/**
 * The configuration editor: plugins (enable/disable, typed settings from their manifests, or the
 * raw JSON) and the Config tab: options the kernel and plugins declare by variable name, grouped
 * into sections, plus custom environment variables.
 * Everything is saved to the one config file (harness.config.yaml) through /api/config; a shell
 * variable overrides the file. Changes apply after a kernel restart (a button here), followed by a
 * page reload.
 *
 * Example:
 *   {showConfig && <ConfigEditor onClose={() => setShowConfig(false)} />}
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { ChangeEvent, ReactNode } from 'react'
import * as api from '../api.ts'
import { own } from '../util.ts'
import { KEYS, load, save as store } from '../storage.ts'
import { FieldEditor } from './fields.tsx'
import type {
  ConfigView,
  Confinement,
  DefaultSessionPlugins,
  EnablePlan,
  EnvField,
  Field,
  PluginView,
  SaveResult,
  ShellView,
  Where,
} from './view.ts'

/* eslint-disable @typescript-eslint/no-explicit-any -- config values are whatever the file and
   the fields' types hold */

type Obj = Record<string, any>

/** Read a dot path. */
const getPath = (o: unknown, key: string): unknown =>
  key
    .split('.')
    .reduce<unknown>((x, k) => (x && typeof x === 'object' ? (x as Obj)[k] : undefined), o)

/** Set (or with undefined, delete) a dot path in a copy. */
function setPath(o: Obj | undefined, key: string, v: unknown): Obj {
  const out: Obj = structuredClone(o || {})
  const parts = key.split('.')
  const last = parts.at(-1) ?? ''
  let cur = out
  for (const p of parts.slice(0, -1)) {
    if (!cur[p] || typeof cur[p] !== 'object') {
      if (v === undefined) {
        return out
      }
      cur[p] = {}
    }
    cur = cur[p]
  }
  if (v === undefined) {
    delete cur[last]
  } else {
    cur[last] = v
  }
  return out
}

/** Deep merge: values of `b` over `a` (plain objects only). */
function merge(a: any, b: any): any {
  if (
    !a ||
    typeof a !== 'object' ||
    Array.isArray(a) ||
    !b ||
    typeof b !== 'object' ||
    Array.isArray(b)
  ) {
    return b === undefined ? a : b
  }
  const out = { ...a }
  for (const [k, v] of Object.entries(b)) {
    out[k] = merge(a[k], v)
  }
  return out
}

/**
 * What to save from an edited "values in effect" JSON: top-level keys that were already saved, or
 * whose value differs from the effective one (so defaults are not pinned into the config file).
 */
function toSave(parsed: Obj, effective: Obj | null, saved: Obj | undefined): Obj {
  const out: Obj = {}
  for (const [k, v] of Object.entries(parsed)) {
    if (k in (saved || {}) || JSON.stringify(v) !== JSON.stringify(effective?.[k])) {
      out[k] = v
    }
  }
  return out
}

/** A field with the value in effect as its placeholder / default label. */
function withEffective(f: Field, effective: Obj | null): Field {
  const eff = effective ? getPath(effective, f.key) : undefined
  if (eff === undefined || eff === null) {
    return f
  }
  return {
    ...f,
    default: typeof eff === 'object' ? f.default : eff,
    placeholder: typeof eff === 'object' ? JSON.stringify(eff) : String(eff),
  }
}

/** Split a server validation message ("a: x; b: y") into per-field errors. */
function fieldErrors(message: string, fields: Field[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of String(message).split('; ')) {
    const f = fields.find(
      (x) =>
        part.startsWith(x.key + ':') ||
        part.startsWith(x.key + '[') ||
        part.startsWith(x.key + '.'),
    )
    if (f) {
      out[f.key] =
        (out[f.key] ? out[f.key] + '; ' : '') + part.slice(f.key.length).replace(/^:\s*/, '')
    } else {
      out._ = (out._ ? out._ + '; ' : '') + part
    }
  }
  return out
}

/** How a saved setting takes effect (field `apply`); none = after a restart. */
const APPLY_BADGE: Record<string, ReactNode> = {
  live: (
    <span className="pbadge" title="Applies when saved, no restart">
      live
    </span>
  ),
  sandbox: (
    <span className="pbadge" title="Applies to sandboxes started after saving; restart the sandbox">
      sandbox restart
    </span>
  ),
}

/** Status badge text and class. */
const badge = (p: PluginView) =>
  p.status === 'loaded'
    ? ['running', 'ok']
    : p.status === 'failed'
      ? ['failed', 'bad']
      : p.status === 'disabled'
        ? ['off', 'off']
        : [p.status, 'off']

/** One line with what a plugin provides and needs (service@version / service range). */
function Deps({ p }: { p: PluginView }) {
  const parts: string[] = []
  if (p.provides?.length) {
    parts.push('provides ' + p.provides.map((s) => `${s.name} ${s.version}`).join(', '))
  }
  if (p.requires?.length) {
    parts.push('needs ' + p.requires.map((s) => `${s.name} ${s.range}`).join(', '))
  }
  if (p.optional?.length) {
    parts.push('uses if present ' + p.optional.map((s) => `${s.name} ${s.range}`).join(', '))
  }
  return parts.length ? <div className="pdeps">{parts.join(' · ')}</div> : null
}

/**
 * Where a plugin runs (in the kernel, its own plugin host, a process under bwrap or not), with
 * the config that decided it in the tooltip. Read-only: set in the config file.
 */
function WhereBadge({ where }: { where: Where | undefined }) {
  if (!where?.mode) {
    return null
  }
  const c = where.confinement
  const [text, cls] =
    where.mode === 'inproc'
      ? ['in-process', 'warn']
      : where.mode.startsWith('host:')
        ? ['plugin host', '']
        : c?.mode === 'bwrap'
          ? ['process · bwrap', 'ok']
          : c
            ? ['process · unconfined', 'warn']
            : ['process', '']
  const tip = [
    where.mode === 'inproc'
      ? 'Runs inside the kernel with its full privileges.'
      : where.mode.startsWith('host:')
        ? `Runs in plugin host "${where.mode.slice(5)}" (Node permission model).`
        : 'Runs as its own process.',
    `Why: ${where.reason}.`,
    c?.why ? `Confinement: ${c.why}.` : '',
    'Change it in the config file (plugins.trusted, plugins.runtime, plugins.confine).',
  ]
    .filter(Boolean)
    .join(' ')
  return (
    <span className={`pbadge ${cls}`} title={tip}>
      {text}
    </span>
  )
}

/**
 * Read-only summary of where plugins run: trusted (in-process) folders, per-plugin runtimes and
 * confinement settings, as the kernel uses them.
 */
function RuntimeSummary({ rc, path }: { rc: ConfigView['runtimeConfig']; path: string }) {
  if (!rc) {
    return null
  }
  const runtimes = Object.entries(rc.runtime || {})
  const conf = rc.confine || {}
  return (
    <div className="runtime-summary hint">
      <div>
        <b>In-process</b> (full kernel privileges): plugins in{' '}
        {rc.trusted.map((t, i) => (
          <span key={t.path}>
            {i > 0 && ', '}
            <code title={t.given}>{t.path}</code>
          </span>
        ))}
        {rc.trustedIsDefault && ' (default)'}. Others run in their own plugin host; process plugins
        under bwrap (mode <code>{conf.mode || 'auto'}</code>).
      </div>
      {runtimes.length > 0 && (
        <div>
          Per plugin:{' '}
          {runtimes.map(([id, mode], i) => (
            <span key={id}>
              {i > 0 && ', '}
              {id} → <code>{mode}</code>
            </span>
          ))}
        </div>
      )}
      <div>
        Edit <code>plugins.trusted</code>, <code>plugins.runtime</code> and{' '}
        <code>plugins.confine</code> in <code>{path}</code> and restart.
      </div>
    </div>
  )
}

/** Where a folder request comes from, for the folder access list. */
const MOUNT_SOURCE: Record<string, string> = {
  manifest: 'declared by the plugin',
  config: 'from its settings',
  grant: 'operator grant (plugins.grants)',
}

/** Where a mount inside a plugin's sandbox comes from, for the sandbox view. */
const SANDBOX_SOURCE: Record<string, string> = {
  plugin: 'plugin folder',
  sdk: 'harness Python SDK',
  command: 'interpreter install',
  operator: 'plugins.confine.ro',
  data: 'its data dir',
  interpreter: 'interpreter import path',
  manifest: 'declared by the plugin, approved',
  config: 'from its settings, approved',
  grant: 'operator grant (plugins.grants)',
}

/**
 * What a confined (bwrap) plugin's sandbox contains, as the kernel built it at start: mounts with
 * their source, network, folder requests still pending and what the interpreter probe found.
 * Besides these and the system folders (/usr, /etc, ...), nothing on the machine is visible.
 *
 * @param props  `c`: the plugin's confinement report (GET /config, where.confinement)
 */
function SandboxView({ c }: { c: Confinement | null | undefined }) {
  if (c?.mode !== 'bwrap') {
    return null
  }
  const list = c.mounts || [
    ...(c.ro || []).map((path) => ({ path, mode: 'ro' as const, source: undefined })),
    ...(c.rw || []).map((path) => ({ path, mode: 'rw' as const, source: undefined })),
  ]
  const rw = list.filter((m) => m.mode === 'rw').length
  const pending = c.pending || []
  const it = c.interpreter
  return (
    <details className="sandbox">
      <summary className="hint">
        Sandbox: {list.length - rw} read-only, {rw} read-write · network{' '}
        {c.net ? 'on (host network, egress proxy)' : 'off'}
        {pending.length > 0 && ` · ${pending.length} pending`}
        {!!it?.refused?.length && ` · ${it.refused.length} import folder(s) not mounted`}
      </summary>
      {list.map((m) => (
        <div key={m.path} className="row gap mount">
          <code>{m.path}</code>
          <span className={`pbadge ${m.mode === 'rw' ? 'warn' : ''}`}>{m.mode}</span>
          {m.source && <span className="muted">{own(SANDBOX_SOURCE, m.source) || m.source}</span>}
        </div>
      ))}
      <div className="hint">
        Plus the system folders (/usr, /etc, ...), a private /tmp, and nothing else.
      </div>
      {pending.map((r) => (
        <div key={r.path} className="row gap mount">
          <code>{r.path}</code>
          <span className="pbadge warn">not mounted</span>
          <span className="muted">waits for approval in Folder access</span>
        </div>
      ))}
      {it && (
        <div className="hint">
          Interpreter <code>{it.python || '?'}</code>
          {it.version ? ` (Python ${it.version})` : ''}
          {Object.keys(it.editable || {}).length > 0 &&
            ` · editable installs: ${Object.keys(it.editable || {}).join(', ')}`}
          {it.error && <div className="field-err">{it.error}</div>}
          {(it.refused || []).map((r) => (
            <div key={r.path} className="field-err">
              not mounted: <code>{r.path}</code> ({r.why})
            </div>
          ))}
        </div>
      )}
    </details>
  )
}

/**
 * Folders a plugin asks for (capabilities.fs, mounts from its settings) and whether each is
 * approved: unapproved ones are not mounted. Approve / revoke write `plugins.approvedMounts` and
 * apply after a restart (docs/SECURITY.md).
 */
function FolderAccess({
  p,
  writable,
  onSaved,
}: {
  p: PluginView
  writable: boolean
  onSaved: () => void
}) {
  const [msg, setMsg] = useState('')
  const list = p.mounts || []
  if (!list.length) {
    return null
  }
  /** Send one approve/revoke change and refresh the editor. */
  async function change(body: Parameters<typeof api.setPluginMounts>[1]) {
    try {
      await api.setPluginMounts(p.id, body)
      setMsg('Saved. Restart to apply.')
      onSaved()
    } catch (err) {
      setMsg((err as Error).message)
    }
  }
  return (
    <div className="mounts">
      <div className="hint">Folder access (read-only unless marked rw)</div>
      {list.map((m) => (
        <div key={m.path} className="row gap mount">
          <code>{m.path}</code>
          <span className={`pbadge ${m.mode === 'rw' ? 'warn' : ''}`}>{m.mode}</span>
          <span className="muted">{own(MOUNT_SOURCE, m.source) || m.source}</span>
          {m.refused ? (
            <span className="field-err">never mounted: {m.refused}</span>
          ) : m.source === 'grant' ? (
            <span className="pbadge ok">granted</span>
          ) : m.approved ? (
            <>
              <span className="pbadge ok">approved</span>
              <button
                type="button"
                className="ghost"
                disabled={!writable}
                onClick={() => change({ revoke: [m.path] })}
              >
                Revoke
              </button>
            </>
          ) : (
            <>
              {m.denied && (
                <span className="pbadge off" title="You denied this request; it is not mounted">
                  denied
                </span>
              )}
              <button
                type="button"
                disabled={!writable}
                title={m.mode === 'rw' ? 'The plugin may change and delete files here' : ''}
                onClick={() => change({ approve: [{ path: m.path, mode: m.mode }] })}
              >
                Approve{m.mode === 'rw' ? ' read-write' : ''}
              </button>
            </>
          )}
        </div>
      ))}
      {msg && <div className="hint">{msg}</div>}
    </div>
  )
}

/** The owner name of the kernel's options among the units. */
const KERNEL = 'kernel'

/**
 * Fields saved together: the kernel's options (keys are paths in the file) or one plugin's
 * (keys are paths in `plugins.config.<id>`), with the saved values and the shell's overrides.
 */
interface Unit {
  owner: string
  fields: Field[]
  /** saved values (secrets masked) */
  config: Obj
  shellValues: Record<string, ShellView>
  effective: Obj | null
}

/** A plugin as a unit of fields. */
const pluginUnit = (p: PluginView): Unit => ({
  owner: p.id,
  fields: p.fields,
  config: p.config || {},
  shellValues: p.shellValues || {},
  effective: p.effective,
})

/** Where the config file holds a field of a unit. */
const pathOf = (u: Unit, f: Field) =>
  u.owner === KERNEL ? f.key : `plugins.config.${u.owner}.${f.key}`

/** The unit of a shell variable that is not the field's ("minutes" for envScale 60000). */
function scaleText(f: Field): string {
  const s = f.envScale
  if (typeof s !== 'number' || s === 1) {
    return ''
  }
  const named: Record<number, string> = { 1000: 'seconds', 60000: 'minutes', 3600000: 'hours' }
  return ` (${own(named, String(s)) || `× ${s}`})`
}

/**
 * The line under a field: where the config file holds it and the shell variable that overrides
 * it (with the shell's value when set), or that none does.
 */
function OptionMeta({ unit, field }: { unit: Unit; field: Field }) {
  const sv = own(unit.shellValues, field.key)
  return (
    <div className="hint option-meta">
      <code>{pathOf(unit, field)}</code> ·{' '}
      {field.env ? (
        <>
          shell: <code>{field.env}</code>
          {scaleText(field)}
          {sv &&
            (sv.error ? (
              <span className="warntext">
                {' '}
                = {sv.value} (ignored: {sv.error})
              </span>
            ) : (
              <>
                {' '}
                = <code>{sv.value}</code>
              </>
            ))}
        </>
      ) : (
        <span className="muted">no shell variable</span>
      )}
    </div>
  )
}

/** Where a field's value comes from: the shell (it wins), the config file, or the default. */
function SourceBadge({ unit, field }: { unit: Unit; field: Field }) {
  const sv = own(unit.shellValues, field.key)
  if (sv && !sv.error) {
    return (
      <span
        className="pbadge warn"
        title={`Set in the shell (wins over the config file): ${sv.name}`}
      >
        shell
      </span>
    )
  }
  if (getPath(unit.config, field.key) !== undefined) {
    return (
      <span className="pbadge ok" title="Set in the config file">
        config file
      </span>
    )
  }
  return <span className="pbadge">default</span>
}

/**
 * One option of a unit: its editor, where its value comes from, how a change applies, where the
 * file holds it and its shell variable. Locked while the shell sets it.
 */
function OptionField({
  unit,
  field,
  value,
  error,
  onChange,
}: {
  unit: Unit
  field: Field
  value: unknown
  error?: string | undefined
  onChange: (v: unknown) => void
}) {
  const sv = own(unit.shellValues, field.key)
  const shell = sv && !sv.error ? sv : undefined
  const f = withEffective(field, unit.effective)
  return (
    <FieldEditor
      field={
        shell && field.type !== 'secret' ? { ...f, placeholder: `${shell.value} (from shell)` } : f
      }
      // a read-only option shows what is in effect (lists and JSON have no placeholder)
      value={value === undefined && field.handEdit ? field.default : value}
      error={error}
      extra={
        <>
          <SourceBadge unit={unit} field={field} />
          {own(APPLY_BADGE, field.apply)}
        </>
      }
      locked={
        shell
          ? `${shell.name} is set in the shell and wins; unset it there to edit this`
          : undefined
      }
      meta={<OptionMeta unit={unit} field={field} />}
      onChange={onChange}
    />
  )
}

/**
 * One plugin: enable toggle, status, and its settings form.
 */
function PluginCard({
  p,
  writable,
  onSaved,
  focused = false,
  sandboxRestartable = false,
  onOpenSection,
}: {
  p: PluginView
  writable: boolean
  onSaved: () => void
  focused?: boolean
  sandboxRestartable?: boolean
  /** show a Config tab section (where a plugin with `settings.section` has its options) */
  onOpenSection?: ((section: string) => void) | undefined
}) {
  const [open, setOpen] = useState(focused)
  const cardRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (focused) {
      cardRef.current?.scrollIntoView({ block: 'start' })
    }
  }, [focused])
  const [draft, setDraft] = useState(p.config)
  const [raw, setRaw] = useState<string | null>(null) // JSON mode text, or null
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [msg, setMsg] = useState('')
  const [sbx, setSbx] = useState(false) // saved settings that apply to sandboxes started from now
  const [warn, setWarn] = useState<string[]>([])
  const [enabled, setEnabled] = useState(p.enabled) // optimistic while saving
  const [ask, setAsk] = useState<(EnablePlan & { on: boolean }) | null>(null) // pending enable/disable plan to confirm
  // a plugin with a Config tab section has its options there, not in this card
  const elsewhere = p.fields.length > 0 && p.section ? p.section : null
  const hasSettings = p.fields.length > 0 && !elsewhere
  useEffect(() => setEnabled(p.enabled), [p.enabled])
  useEffect(() => setDraft(p.config), [JSON.stringify(p.config)])
  const dirty = JSON.stringify(draft) !== JSON.stringify(p.config)
  const [text, cls] = badge(p)

  /**
   * Toggle enabled: first ask the server what else changes (dependencies, dependents, a
   * confirmation the plugin asks for); if anything does, show it and let the user choose.
   */
  async function toggle(e: ChangeEvent<HTMLInputElement>) {
    setMsg('')
    setWarn([])
    const on = e.target.checked
    try {
      const plan: EnablePlan = await api.planPluginEnabled(p.id, on)
      if (plan.enable.length || plan.disable.length || plan.confirm || plan.problems.length) {
        setAsk({ on, ...plan })
        return
      }
      await apply(on, {})
    } catch (err) {
      setMsg((err as Error).message)
    }
  }

  /** Write the change (with `cascade` the dependencies/dependents change too). */
  async function apply(on: boolean, opts: { cascade?: boolean; confirmed?: boolean }) {
    setAsk(null)
    setEnabled(on)
    try {
      const r = await api.setPluginEnabled(p.id, on, opts)
      setWarn(r.warnings || [])
      onSaved()
    } catch (err) {
      setEnabled(!on)
      setMsg((err as Error).message)
    }
  }

  /** Save changed fields (or the raw JSON). */
  async function save() {
    setErrors({})
    setMsg('')
    let r: SaveResult
    try {
      if (raw !== null) {
        let config: Obj
        try {
          config = JSON.parse(raw || '{}')
        } catch (err) {
          return setErrors({ _: `Invalid JSON: ${(err as Error).message}` })
        }
        r = await api.savePluginConfig(p.id, { config: toSave(config, p.effective, p.config) })
        setRaw(null)
      } else {
        const values: Obj = {}
        for (const f of p.fields) {
          const a = getPath(draft, f.key)
          if (JSON.stringify(a) !== JSON.stringify(getPath(p.config, f.key))) {
            values[f.key] = a === undefined ? null : a
          }
        }
        r = await api.savePluginConfig(p.id, { values })
      }
      setSbx(!!r.sandboxRestart)
      const shadowed = r.shadowed?.length
        ? ` The shell still overrides ${r.shadowed.join(', ')}.`
        : ''
      setMsg(
        (r.restartNeeded
          ? 'Saved. Restart to apply.'
          : r.sandboxRestart
            ? 'Applied. Running sandboxes keep their old settings until restarted.'
            : 'Saved and applied.') + shadowed,
      )
      onSaved()
    } catch (err) {
      setErrors(fieldErrors((err as Error).message, p.fields))
    }
  }

  /** Restart running sandbox containers (files kept) so the new settings apply. */
  async function restartSandbox() {
    try {
      const r = await api.restartSandbox()
      setSbx(false)
      setMsg(
        r.restarted
          ? `Restarted ${r.restarted} sandbox(es); each starts again with the new settings on next use.`
          : 'No sandbox was running; new ones start with the new settings.',
      )
    } catch (err) {
      setMsg((err as Error).message)
    }
  }

  return (
    <div ref={cardRef} className={`pcard ${p.enabled ? '' : 'dim'}`}>
      <div className="pcard-head">
        <label className="switch" title="Enable or disable (applies after a restart)">
          <input
            type="checkbox"
            checked={enabled}
            disabled={!writable || !!ask}
            onChange={toggle}
          />
        </label>
        <button
          type="button"
          className="pname"
          disabled={!hasSettings}
          title={hasSettings ? 'Settings' : 'This plugin has no settings'}
          onClick={() => setOpen(!open)}
        >
          {hasSettings ? (open ? '▾ ' : '▸ ') : ''}
          <b>{p.id}</b> <span className="ver">{p.version}</span>
        </button>
        {elsewhere ? (
          <button
            type="button"
            className="ghost small"
            title="All its options are in the Config tab"
            onClick={() => onOpenSection?.(elsewhere)}
          >
            Settings: Config → {elsewhere}
          </button>
        ) : (
          !hasSettings && <span className="pbadge off">no settings</span>
        )}
        <span className={`pbadge ${cls}`}>{text}</span>
        <WhereBadge where={p.where} />
        {(p.mounts || []).some((m) => !m.approved && !m.refused && !m.denied) && (
          <span className="pbadge warn" title="Folders this plugin asks for are not mounted yet">
            folder access to approve
          </span>
        )}
        {p.enabled !== (p.status !== 'disabled') && (
          <span className="pbadge warn">restart to {p.enabled ? 'enable' : 'disable'}</span>
        )}
      </div>
      <div className="pdesc">{p.description}</div>
      <Deps p={p} />
      <SandboxView c={p.where?.confinement} />
      <FolderAccess p={p} writable={writable} onSaved={onSaved} />
      {(p.problems || []).map((x) => (
        <div key={x} className="field-err">
          {x}
        </div>
      ))}
      {ask && (
        <div className="confirm">
          {ask.confirm && <div>{ask.confirm}</div>}
          {ask.enable.length > 0 && (
            <div>
              Enabling <b>{p.id}</b> also needs: <b>{ask.enable.join(', ')}</b>.
            </div>
          )}
          {ask.disable.length > 0 && (
            <div>
              These depend on <b>{p.id}</b> and would fail to load: <b>{ask.disable.join(', ')}</b>.
            </div>
          )}
          {ask.problems.map((x) => (
            <div key={x} className="field-warn">
              ⚠ {x}
            </div>
          ))}
          <div className="row end gap">
            <button type="button" className="ghost" onClick={() => setAsk(null)}>
              Cancel
            </button>
            {(ask.enable.length > 0 || ask.disable.length > 0) && (
              <button
                type="button"
                className="ghost"
                onClick={() => apply(ask.on, { confirmed: true })}
              >
                Only {p.id}
              </button>
            )}
            <button
              type="button"
              className="primary"
              onClick={() => apply(ask.on, { cascade: true, confirmed: true })}
            >
              {ask.on
                ? ask.enable.length
                  ? `Enable all (${ask.enable.length + 1})`
                  : 'Enable'
                : ask.disable.length
                  ? `Disable all (${ask.disable.length + 1})`
                  : 'Disable'}
            </button>
          </div>
        </div>
      )}
      {p.error && <div className="field-err">{p.error}</div>}
      {warn.map((w) => (
        <div key={w} className="field-warn">
          ⚠ {w}
        </div>
      ))}
      {msg && (
        <div className="hint row gap">
          {msg}
          {sbx && sandboxRestartable && (
            <button type="button" className="primary" onClick={restartSandbox}>
              Restart sandbox
            </button>
          )}
        </div>
      )}
      {open && hasSettings && (
        <div className="pbody">
          {p.schemaErrors.length > 0 && (
            <div className="field-err">Manifest settings problems: {p.schemaErrors.join('; ')}</div>
          )}
          {raw === null ? (
            p.fields.map((f) => (
              <OptionField
                key={f.key}
                unit={pluginUnit(p)}
                field={f}
                value={getPath(draft, f.key)}
                error={errors[f.key]}
                onChange={(v) => setDraft(setPath(draft, f.key, v))}
              />
            ))
          ) : (
            <>
              <div className="hint">
                {p.effective
                  ? 'The values in effect (defaults, saved settings, shell overrides). Only values you change, or that were already saved, are written to the config file.'
                  : 'The saved config (this plugin does not report its defaults).'}
              </div>
              <textarea
                className="mono"
                rows={16}
                value={raw}
                onChange={(e) => setRaw(e.target.value)}
              />
            </>
          )}
          {errors._ && <div className="field-err">{errors._}</div>}
          <div className="row end gap">
            <button
              type="button"
              className="ghost"
              onClick={() =>
                setRaw(
                  raw === null ? JSON.stringify(merge(p.effective || {}, draft), null, 2) : null,
                )
              }
            >
              {raw === null ? 'Edit as JSON' : 'Back to form'}
            </button>
            <button
              type="button"
              className="ghost"
              disabled={!dirty && raw === null}
              onClick={() => (setDraft(p.config), setRaw(null), setErrors({}))}
            >
              Discard
            </button>
            <button
              type="button"
              className="primary"
              disabled={!writable || (!dirty && raw === null)}
              onClick={save}
            >
              Save
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

/** Sidebar order; sections from other plugins' `settings.section` follow these. */
const SECTIONS = ['General', 'Server', 'Kernel', 'Provider', 'Sandbox', 'Security']

/** What a section shows: an option of a unit, or a variable by name (process / shell-only). */
type Item = { kind: 'opt'; unit: Unit; field: Field } | { kind: 'env'; field: EnvField }

/**
 * A config group: a box whose title folds its options. Folded groups keep their fields mounted
 * (hidden), so nothing typed is lost; `note` is shown next to the title while it is folded.
 *
 * Example: <Group title="s2cache" open={open} onToggle={toggle}>…options…</Group>
 */
function Group({
  title,
  open,
  onToggle,
  note,
  children,
}: {
  title: string
  open: boolean
  onToggle: () => void
  note?: string
  children: ReactNode
}) {
  return (
    <fieldset className={`envgroup${open ? '' : ' folded'}`}>
      <legend>
        <button
          type="button"
          className="grouptoggle"
          aria-expanded={open}
          title={open ? 'Fold this group' : 'Unfold this group'}
          onClick={onToggle}
        >
          <span aria-hidden="true">{open ? '▾' : '▸'}</span> {title}
        </button>
        {!open && note && <span className="groupnote">{note}</span>}
      </legend>
      <div hidden={!open}>{children}</div>
    </fieldset>
  )
}

/**
 * The config tab: a sidebar of sections (General, Server, Kernel, Provider, Sandbox, Security, …)
 * and the selected section's options in groups: the kernel's options, every option of each plugin
 * that names the section (`settings.section`; its Plugins card links here), and process variables.
 * A value comes from the shell the server started in, else the config file, else its default.
 * `extras` maps a section to content shown above its options (this browser's LLM settings).
 * Edits in all sections are saved together.
 */
function ConfigTab({
  data,
  onSaved,
  section,
  onSection,
  extras = {},
}: {
  data: ConfigView
  onSaved: () => void
  section: string
  onSection: (s: string) => void
  extras?: Record<string, ReactNode>
}) {
  const [edits, setEdits] = useState<Record<string, Obj>>({}) // owner -> key -> value | null (remove)
  const [errs, setErrs] = useState<Record<string, Record<string, string>>>({}) // owner -> key -> error
  const [sbx, setSbx] = useState(false) // saved options that apply to sandboxes started from now
  const [draft, setDraft] = useState<Record<string, any>>({}) // variable -> value (set) | null (remove from file)
  const [newKey, setNewKey] = useState('')
  const [newVal, setNewVal] = useState('')
  const [msg, setMsg] = useState('')
  const [loc, setLoc] = useState<Partial<Record<'config', string>>>({}) // new path ('' = default)
  const [copy, setCopy] = useState(true)
  const [sp, setSp] = useState<
    (DefaultSessionPlugins & { error?: undefined }) | { error: string } | null
  >(null) // {plugins, sessionPlugins} from agent-loop, or {error}
  const [spDraft, setSpDraft] = useState<string[] | null | undefined>(undefined) // null: all; undefined: unchanged
  useEffect(() => {
    api
      .defaultSessionPlugins()
      .then(setSp)
      .catch((e: Error) => setSp({ error: e.message }))
  }, [data])
  /** Folded groups ("Section/Group" -> true), remembered in this browser. */
  const [folded, setFolded] = useState<Record<string, boolean>>(() => load(KEYS.configFolded, {}))
  /** Fold or unfold groups and remember it. */
  const setFold = (next: Record<string, boolean>) => {
    setFolded(next)
    store(KEYS.configFolded, next)
  }
  const edited = Object.values(edits).reduce((n, e) => n + Object.keys(e).length, 0)
  const changes =
    edited + Object.keys(draft).length + Object.keys(loc).length + (spDraft !== undefined ? 1 : 0)
  const declared = new Set(data.envFields.map((f) => f.key))
  /** The units shown here: the kernel's options and plugins with a section, in section order. */
  const units = useMemo(() => {
    const kernel: Unit = {
      owner: KERNEL,
      fields: data.kernel?.fields || [],
      config: data.kernel?.config || {},
      shellValues: data.kernel?.shellValues || {},
      effective: null,
    }
    const plugins = data.plugins
      .filter((p) => p.section && p.fields.length)
      .sort((a, b) => (a.sectionOrder ?? 100) - (b.sectionOrder ?? 100) || a.id.localeCompare(b.id))
    return new Map<string, { unit: Unit; plugin?: PluginView }>([
      [KERNEL, { unit: kernel }],
      ...plugins.map((p) => [p.id, { unit: pluginUnit(p), plugin: p }] as const),
    ])
  }, [data])
  /** section -> group -> items (groups in the order first seen: kernel, plugins, variables) */
  const sections = useMemo(() => {
    const m = new Map<string, Map<string, Item[]>>(SECTIONS.map((s) => [s, new Map()]))
    /** Add an item to a section's group. */
    const add = (s: string, g: string, item: Item) => {
      let gm = m.get(s)
      if (!gm) {
        gm = new Map()
        m.set(s, gm)
      }
      gm.set(g, [...(gm.get(g) || []), item])
    }
    for (const { unit, plugin } of units.values()) {
      for (const f of unit.fields) {
        const s = plugin ? (plugin.section as string) : f.section || 'Kernel'
        add(s, f.group || (plugin ? plugin.id : ''), { kind: 'opt', unit, field: f })
      }
    }
    for (const f of data.envFields) {
      const s = f.section || f.plugin
      add(s, f.group && f.group !== s ? f.group : '', { kind: 'env', field: f })
    }
    return m
  }, [data, units])
  const custom = Object.keys(data.env).filter(
    (k) => !declared.has(k) && data.env[k]?.source === 'file',
  )
  const current = sections.has(section) ? section : 'General'
  /** Plugins whose options (or variables) a section shows, e.g. the sandbox backend. */
  const pluginsOf = (s: string) => {
    const ids = new Set<string>()
    for (const items of sections.get(s)?.values() || []) {
      for (const it of items) {
        const id = it.kind === 'opt' ? it.unit.owner : it.field.plugin
        if (id !== KERNEL) {
          ids.add(id)
        }
      }
    }
    return data.plugins
      .filter((p) => ids.has(p.id))
      .sort((a, b) => (a.sectionOrder ?? 100) - (b.sectionOrder ?? 100))
  }
  /** Unsaved edits per section (for the sidebar dot). */
  const dirtyIn = (s: string) =>
    (s === 'General' && (Object.keys(loc).length > 0 || spDraft !== undefined)) ||
    [...(sections.get(s)?.values() || [])].some((items) =>
      items.some((it) =>
        it.kind === 'opt'
          ? Object.hasOwn(edits[it.unit.owner] || {}, it.field.key)
          : Object.hasOwn(draft, it.field.key),
      ),
    ) ||
    (s === 'General' && Object.keys(draft).some((k) => !declared.has(k)))

  /** The editor's value of a unit's option: the edit, else the saved value. */
  const optValue = (u: Unit, f: Field) => {
    const e = edits[u.owner]
    if (e && Object.hasOwn(e, f.key)) {
      return e[f.key] === null ? undefined : e[f.key]
    }
    return getPath(u.config, f.key)
  }
  /** Record an edit (undefined: remove the saved value, or drop the edit when nothing is saved). */
  const setOpt = (u: Unit, f: Field, v: unknown) => {
    const e = { ...(edits[u.owner] || {}) }
    const saved = getPath(u.config, f.key)
    if (v === undefined) {
      if (saved === undefined) {
        delete e[f.key]
      } else {
        e[f.key] = null
      }
    } else if (JSON.stringify(v) === JSON.stringify(saved)) {
      delete e[f.key]
    } else {
      e[f.key] = v
    }
    setEdits({ ...edits, [u.owner]: e })
  }

  /** Current editor value of a variable (env values are strings; numbers for integer fields). */
  const valueOf = (f: EnvField) => {
    if (f.key in draft) {
      return draft[f.key] === null ? undefined : draft[f.key]
    }
    const e = data.env[f.key]
    if (!e || e.source !== 'file' || f.type === 'secret') {
      return undefined
    }
    if (f.type === 'boolean') {
      return e.value === 'true'
    }
    if (f.type === 'integer' || f.type === 'number') {
      const n = e.value === '' ? NaN : Number(e.value)
      return Number.isNaN(n) ? undefined : n // unparsable (or masked) text: show as unset
    }
    return e.value
  }

  /** Save the edits (all sections): env variables, file locations, default chat plugins. */
  async function save() {
    const set: Record<string, string> = {}
    const unset: string[] = []
    for (const [k, v] of Object.entries(draft)) {
      if (v === null) {
        unset.push(k)
      } else {
        set[k] = String(v)
      }
    }
    const done: string[] = []
    let restart = false
    let sandbox = false
    const shadowed: string[] = []
    const failed: Record<string, Record<string, string>> = {}
    const left: Record<string, Obj> = {}
    for (const [owner, values] of Object.entries(edits)) {
      if (!Object.keys(values).length) {
        continue
      }
      try {
        const r: SaveResult =
          owner === KERNEL
            ? await api.saveKernel({ values })
            : await api.savePluginConfig(owner, { values })
        restart ||= !!r.restartNeeded
        sandbox ||= !!r.sandboxRestart
        shadowed.push(...(r.shadowed || []))
      } catch (err) {
        failed[owner] = fieldErrors((err as Error).message, units.get(owner)?.unit.fields || [])
        left[owner] = values
      }
    }
    setEdits(left)
    setErrs(failed)
    setSbx(sandbox && !restart)
    if (edited) {
      const n = Object.keys(failed).length
      done.push(
        n
          ? `Not saved: ${Object.keys(failed).join(', ')} (see the fields).`
          : restart
            ? 'Saved to the config file. Restart to apply.'
            : sandbox
              ? 'Applied. Running sandboxes keep their old settings until restarted.'
              : 'Saved and applied.',
      )
      if (shadowed.length) {
        done.push(`The shell still overrides ${shadowed.join(', ')}.`)
      }
    }
    try {
      if (spDraft !== undefined) {
        await api.savePluginConfig('agent-loop', { values: { sessionPlugins: spDraft } })
        setSpDraft(undefined)
        done.push('Default chat plugins applied (new chats).')
      }
      if (Object.keys(draft).length) {
        await api.saveEnv({ set, unset })
        setDraft({})
        done.push('Saved to the config file. Restart to apply.')
      }
      if (Object.keys(loc).length) {
        const body: { copy: boolean; config?: string | null } = { copy }
        if (loc.config !== undefined) {
          body.config = loc.config.trim() || null
        }
        await api.saveLocations(body)
        setLoc({})
        done.push('Config file location saved. Restart to switch files.')
      }
      setMsg(done.join(' '))
      onSaved()
    } catch (err) {
      setMsg((err as Error).message)
    }
  }

  /** Where the current value comes from: shell (wins), config file, default or unset. */
  const source = (k: string) => {
    const e = data.env[k]
    if (!e || e.source === 'unset') {
      return <span className="pbadge off">unset</span>
    }
    if (e.source === 'default') {
      return (
        <span className="pbadge" title={`Default: ${e.value}`}>
          default
        </span>
      )
    }
    return e.source === 'file' ? (
      <span className="pbadge ok" title="Set in the config file">
        config file
      </span>
    ) : (
      <span
        className="pbadge warn"
        title={`Set in the shell (wins over the config file): ${e.value}`}
      >
        shell
      </span>
    )
  }

  /** Why an option cannot be edited here: the shell sets it, or only the shell may. */
  const lockOf = (f: EnvField) =>
    f.shellOnly
      ? `Read from the shell only (${f.key})`
      : data.env[f.key]?.source === 'shell'
        ? `${f.key} is set in the shell and wins; unset it there to edit this`
        : undefined

  /** Placeholder: the value in effect when not set in the file. */
  const placeholderOf = (f: EnvField) => {
    const e = data.env[f.key]
    if (f.type !== 'secret' && e?.source === 'shell') {
      return `${e.value} (from shell)`
    }
    if (e?.source === 'default') {
      return `${e.value} (default)`
    }
    return f.placeholder
  }

  /** One variable's editor with its source badge. */
  const field = (f: EnvField) => (
    <FieldEditor
      key={f.key}
      field={{ ...f, label: f.label || f.key, placeholder: placeholderOf(f) }}
      value={valueOf(f)}
      masked={
        f.type === 'secret' && data.env[f.key]?.set && !(f.key in draft)
          ? data.env[f.key]?.value
          : ''
      }
      extra={source(f.key)}
      locked={lockOf(f)}
      onChange={(v) =>
        setDraft({
          ...draft,
          [f.key]: v === undefined ? (data.env[f.key]?.source === 'file' ? null : undefined) : v,
        })
      }
    />
  )

  const general = (
    <>
      {(data.legacy || []).length > 0 && (
        <Group
          title="Old files not read any more"
          open={!folded['General/Old files not read any more']}
          onToggle={() =>
            setFold({
              ...folded,
              'General/Old files not read any more': !folded['General/Old files not read any more'],
            })
          }
        >
          {(data.legacy || []).map((l) => (
            <div key={l.file} className="hint warntext">
              ⚠ {l.message}
            </div>
          ))}
        </Group>
      )}
      <Group
        title="Files"
        open={!folded['General/Files']}
        onToggle={() => setFold({ ...folded, 'General/Files': !folded['General/Files'] })}
      >
        {[
          [
            'config',
            'Config file',
            data.configPath,
            'Every setting, API keys included (mode 0600). A shell variable overrides the value it names',
          ],
        ].map(([key, label, inUse, help]) => {
          const k = key as 'config'
          const l = data.locations?.[k] || {}
          const fixed = l.source === 'shell' || l.source === 'fixed' || !data.restartable
          const next = loc[k] !== undefined ? loc[k].trim() || l.default : l.path
          return (
            <div key={key} className="field">
              <div className="row gap">
                <label className="grow">{label}</label>
                <span
                  className={`pbadge ${l.source === 'shell' ? 'warn' : l.source === 'file' ? 'ok' : ''}`}
                >
                  {l.source === 'file' ? 'set here' : l.source || 'default'}
                </span>
              </div>
              <input
                value={loc[k] ?? (l.source === 'file' ? l.path : '')}
                placeholder={l.source === 'shell' ? inUse : l.default || inUse}
                disabled={fixed}
                onChange={(e) => setLoc({ ...loc, [k]: e.target.value })}
              />
              <div className="hint">
                {help}.{' '}
                {l.source === 'shell'
                  ? `Set by ${l.variable} in the shell.`
                  : !data.restartable
                    ? 'This server cannot restart itself; set it in the shell.'
                    : `Empty: the default. Shell override: ${l.variable}.`}
              </div>
              {next && inUse && next !== inUse && (
                <div className="hint warntext">
                  ⚠ In use: <code>{inUse}</code>. {loc[k] !== undefined ? 'After saving, a' : 'A'}{' '}
                  restart switches to <code>{next}</code>.
                </div>
              )}
            </div>
          )
        })}
        {Object.keys(loc).length > 0 && (
          <label className="check">
            <input type="checkbox" checked={copy} onChange={(e) => setCopy(e.target.checked)} />
            Copy the current file to a new location that does not exist yet
          </label>
        )}
      </Group>
      <Group
        title="Plugins enabled in new sessions"
        open={!folded['General/Plugins enabled in new sessions']}
        onToggle={() =>
          setFold({
            ...folded,
            'General/Plugins enabled in new sessions':
              !folded['General/Plugins enabled in new sessions'],
          })
        }
      >
        {!sp && <div className="hint">Loading…</div>}
        {sp?.error && <div className="hint">Unavailable (agent-loop): {sp.error}</div>}
        {sp &&
          'plugins' in sp &&
          ((d: DefaultSessionPlugins) => {
            const list = spDraft !== undefined ? spDraft : d.sessionPlugins
            const all = list === null
            const sw = new Map(d.plugins.map((p) => [p.id, p]))
            // every loaded plugin; the ones the chat footer cannot switch (no tools or system
            // prompt: agent-loop, llm, approvals, ui-web, …) always run, so they are locked on
            const ids = [
              ...new Set([
                ...data.plugins.filter((p) => p.status === 'loaded').map((p) => p.id),
                ...d.plugins.map((p) => p.id),
              ]),
            ].sort()
            const locked = (id: string) => !sw.has(id)
            const on = new Set(list === null ? ids : [...list, ...ids.filter(locked)])
            /** Toggle one plugin (an explicit list from then on). */
            const toggle = (id: string) => {
              const next = new Set(on)
              next.has(id) ? next.delete(id) : next.add(id)
              setSpDraft(ids.filter((x) => next.has(x) && !locked(x)))
            }
            return (
              <>
                <label className="check">
                  <input
                    type="checkbox"
                    checked={all}
                    onChange={(e) =>
                      setSpDraft(e.target.checked ? null : ids.filter((x) => !locked(x)))
                    }
                  />
                  All plugins (also ones installed later)
                </label>
                {ids.map((id) => {
                  const p = sw.get(id)
                  return (
                    <label
                      key={id}
                      className="check"
                      title={p ? [...p.tools, ...p.context].join(', ') : ''}
                    >
                      <input
                        type="checkbox"
                        disabled={all || locked(id)}
                        checked={on.has(id)}
                        onChange={() => toggle(id)}
                      />
                      <code>{id}</code>
                      <span className="hint">
                        {locked(id)
                          ? 'always on'
                          : p
                            ? [
                                p.tools.length ? `${p.tools.length} tool(s)` : '',
                                p.context.length ? 'system prompt' : '',
                              ]
                                .filter(Boolean)
                                .join(', ')
                            : ''}
                      </span>
                    </label>
                  )
                })}
                <p className="hint">
                  The plugins a new chat starts with; change them in a running chat from Plugins in
                  the sidebar footer. "Always on" plugins add no tools or system-prompt text and run
                  in every chat (replace the plugin to change one). Takes effect when saved (no
                  restart).
                </p>
              </>
            )
          })(sp)}
      </Group>
      <Group
        title="Custom variables"
        open={!folded['General/Custom variables']}
        onToggle={() =>
          setFold({ ...folded, 'General/Custom variables': !folded['General/Custom variables'] })
        }
      >
        <div className="hint">
          The config file&apos;s <code>env:</code> section: exported to the kernel&apos;s
          environment (and so to the processes it starts) unless the shell sets them.
        </div>
        {custom.map((k) => (
          <div key={k} className="list-row">
            <code className="grow">{k}</code>
            <input
              className="grow2"
              placeholder={data.env[k]?.value}
              value={draft[k] ?? ''}
              onChange={(e) => setDraft({ ...draft, [k]: e.target.value })}
            />
            <button
              type="button"
              className="ghost"
              title="Remove from the config file (env:)"
              onClick={() => setDraft({ ...draft, [k]: null })}
            >
              {draft[k] === null ? 'removed' : '✕'}
            </button>
          </div>
        ))}
        <div className="list-row">
          <input
            className="grow"
            placeholder="NAME"
            value={newKey}
            onChange={(e) => setNewKey(e.target.value.toUpperCase())}
          />
          <input
            className="grow2"
            placeholder="value"
            value={newVal}
            onChange={(e) => setNewVal(e.target.value)}
          />
          <button
            type="button"
            className="ghost"
            disabled={!/^[A-Z_][A-Z0-9_]*$/.test(newKey)}
            onClick={() => {
              setDraft({ ...draft, [newKey]: newVal })
              setNewKey('')
              setNewVal('')
            }}
          >
            + Add
          </button>
        </div>
        {Object.entries(draft)
          .filter(([k, v]) => v !== null && !declared.has(k) && !custom.includes(k))
          .map(([k, v]) => (
            <div key={k} className="hint">
              new: <code>{k}</code> = {String(v)}
            </div>
          ))}
      </Group>
    </>
  )

  const groups = [...(sections.get(current) || new Map<string, Item[]>())]
  const owners = pluginsOf(current)
  /** The group's options with an unsaved edit or an error (what a folded group must not hide). */
  const groupStats = (g: string) => {
    let changed = 0
    let errors = 0
    for (const it of groups.find(([n]) => n === g)?.[1] || []) {
      if (it.kind === 'opt') {
        changed += edits[it.unit.owner]?.[it.field.key] !== undefined ? 1 : 0
        errors += errs[it.unit.owner]?.[it.field.key] ? 1 : 0
      }
    }
    return { changed, errors }
  }
  /** A group with an error stays open. */
  const groupIssue = (g: string) => groupStats(g).errors > 0
  /** What a folded group shows next to its title. */
  const groupNote = (g: string) => {
    const n = groups.find(([name]) => name === g)?.[1].length || 0
    const { changed } = groupStats(g)
    return `${n} option${n === 1 ? '' : 's'}${changed ? `, ${changed} unsaved` : ''}`
  }
  /** One item of a group: a unit's option or a variable. */
  const item = (it: Item) =>
    it.kind === 'env' ? (
      field(it.field)
    ) : (
      <OptionField
        key={`${it.unit.owner}:${it.field.key}`}
        unit={it.unit}
        field={it.field}
        value={optValue(it.unit, it.field)}
        error={errs[it.unit.owner]?.[it.field.key]}
        onChange={(v) => setOpt(it.unit, it.field, v)}
      />
    )
  /** Restart running sandbox containers (files kept) so new sandbox options apply. */
  async function restartSandbox() {
    try {
      const r = await api.restartSandbox()
      setSbx(false)
      setMsg(
        r.restarted
          ? `Restarted ${r.restarted} sandbox(es); each starts again with the new settings on next use.`
          : 'No sandbox was running; new ones start with the new settings.',
      )
    } catch (err) {
      setMsg((err as Error).message)
    }
  }
  return (
    <div className="settings">
      <nav className="settings-nav">
        {[...sections.keys()]
          .filter((s) => s === 'General' || sections.get(s)?.size || own(extras, s))
          .map((s) => (
            <button
              key={s}
              type="button"
              className={s === current ? 'on' : ''}
              onClick={() => onSection(s)}
            >
              {s}
              {dirtyIn(s) && <span className="dot" title="Unsaved changes" />}
            </button>
          ))}
      </nav>
      <div className="settings-main">
        <h3>{current}</h3>
        {owners.length > 0 && (
          <p className="hint">
            From{' '}
            {owners.map((p, i) => (
              <span key={p.id}>
                {i > 0 && ', '}
                <code>{p.id}</code>
                {p.status !== 'loaded' && (
                  <span
                    className="pbadge off"
                    title="Its options are saved; they apply once it runs"
                  >
                    {p.enabled ? p.status : 'off'}
                  </span>
                )}
              </span>
            ))}
            . Under each option: where the config file holds it and the shell variable that
            overrides it.
          </p>
        )}
        {Object.keys(errs[KERNEL] || {}).includes('_') && (
          <div className="field-err">{errs[KERNEL]?._}</div>
        )}
        {own(extras, current)}
        {current === 'General' && general}
        {groups.filter(([g]) => g).length > 1 && (
          <div className="row end gap groupall">
            <button
              type="button"
              className="ghost"
              onClick={() =>
                setFold({
                  ...folded,
                  ...Object.fromEntries(
                    groups
                      .filter(([g]) => g && !groupIssue(g))
                      .map(([g]) => [`${current}/${g}`, true]),
                  ),
                })
              }
            >
              Fold all
            </button>
            <button
              type="button"
              className="ghost"
              onClick={() =>
                setFold({
                  ...folded,
                  ...Object.fromEntries(
                    groups.filter(([g]) => g).map(([g]) => [`${current}/${g}`, false]),
                  ),
                })
              }
            >
              Unfold all
            </button>
          </div>
        )}
        {groups.map(([g, items]) =>
          g ? (
            <Group
              key={g}
              title={g}
              open={!folded[`${current}/${g}`] || groupIssue(g)}
              note={groupNote(g)}
              onToggle={() =>
                setFold({ ...folded, [`${current}/${g}`]: !folded[`${current}/${g}`] })
              }
            >
              {items.map(item)}
            </Group>
          ) : (
            <div key="_">{items.map(item)}</div>
          ),
        )}
        {Object.entries(errs)
          .filter(([owner, e]) => owner !== KERNEL && e._)
          .map(([owner, e]) => (
            <div key={owner} className="field-err">
              {owner}: {e._}
            </div>
          ))}
        {msg && (
          <div className="hint row gap">
            {msg}
            {sbx && data.sandboxRestartable && (
              <button type="button" className="primary" onClick={restartSandbox}>
                Restart sandbox
              </button>
            )}
          </div>
        )}
        {/* managed mode: the operator's settings, shown read-only (no Save) */}
        {!data.managed && (
          <div className="row end gap settings-save">
            {changes > 0 && <span className="hint">{changes} unsaved change(s)</span>}
            <button
              type="button"
              className="ghost"
              disabled={!changes}
              onClick={() => {
                setDraft({})
                setEdits({})
                setErrs({})
                setLoc({})
                setSpDraft(undefined)
              }}
            >
              Discard
            </button>
            <button
              type="button"
              className="primary"
              disabled={!data.writable || !changes}
              onClick={save}
            >
              Save
            </button>
          </div>
        )}
      </div>
    </div>
  )
}

/**
 * Links to the gateway's own pages (My keys / endpoints / s2cache, Sign out): shown only when the
 * server answers `/_gw/me`, i.e. behind a multi-user gateway.
 */
function GatewayAccount() {
  const [user, setUser] = useState('')
  useEffect(() => {
    api.gatewayUser().then(setUser, () => undefined)
  }, [])
  if (!user) {
    return null
  }
  return (
    <>
      <a className="ghost" href="/_gw/me/own" title={`Signed in as ${user}`}>
        My keys &amp; services
      </a>
      <form method="post" action="/_gw/logout" style={{ display: 'inline' }}>
        <button type="submit" className="ghost">
          Sign out
        </button>
      </form>
    </>
  )
}

/**
 * The settings dialog: Config (sectioned variables; `llm` = this browser's LLM settings, rendered
 * by the app, shown in the Provider section) and Plugins (enable/disable and plugin settings).
 */
export default function ConfigEditor({
  onClose,
  llm,
  focus = null,
}: {
  onClose: () => void
  llm?: ReactNode
  focus?: string | null
}) {
  const [data, setData] = useState<ConfigView | null>(null)
  const [error, setError] = useState('')
  const [tab, setTab] = useState(focus ? 'plugins' : 'config')
  const [restarting, setRestarting] = useState(false)
  const [filter, setFilter] = useState('')
  const [section, setSection] = useState(() => {
    try {
      return sessionStorage.getItem('harness.configSection') || 'General'
    } catch {
      return 'General'
    }
  })
  /** Show a Config tab section (remembered for this browser tab). */
  const openSection = (s: string) => {
    setSection(s)
    setTab('config')
    try {
      sessionStorage.setItem('harness.configSection', s)
    } catch {
      // ignore: storage unavailable (private mode); the section is just not remembered
    }
  }

  /** (Re)load the configuration. */
  const load = () =>
    api
      .getConfig()
      .then((d: ConfigView) => {
        setData(d)
        setError('')
      })
      .catch((e: Error) => setError(e.message))
  useEffect(() => {
    load()
  }, [])
  // asked to show a plugin whose options are in a Config tab section: show that section
  const focusSection = data?.plugins.find((p) => p.id === focus && p.fields.length)?.section
  useEffect(() => {
    if (focusSection) {
      openSection(focusSection)
    }
  }, [focusSection])

  /** Restart the kernel, then reload the page (new token, new plugin set). */
  async function restart() {
    setRestarting(true)
    try {
      await api.restartKernel()
      window.location.reload()
    } catch (e) {
      setError(`Restart failed: ${(e as Error).message}`)
      setRestarting(false)
    }
  }

  const plugins = (data?.plugins || []).filter(
    (p) =>
      !filter || (p.id + ' ' + (p.description || '')).toLowerCase().includes(filter.toLowerCase()),
  )
  return (
    <div className="overlay" onClick={onClose}>
      <div className="modal wide config" onClick={(e) => e.stopPropagation()}>
        <div className="row">
          <h2>Settings</h2>
          <span className="spacer" />
          <GatewayAccount />
          <button type="button" className="ghost" onClick={onClose}>
            Close
          </button>
        </div>
        {error && <div className="status bad">{error}</div>}
        {data?.managed ? (
          <div className="status warnbox managed-note">
            Managed by the operator: settings are read-only here.
          </div>
        ) : (
          data &&
          !data.writable && (
            <div className="status bad">Read-only: this server has no config file to write.</div>
          )
        )}
        {data?.pluginsFromEnv && (
          <div className="status bad">
            HARNESS_PLUGINS=<code>{data.pluginsFromEnv}</code> is set in the server's environment
            and overrides the enabled list.
          </div>
        )}
        {data?.restartNeeded && (
          <div className="status warnbox">
            Saved changes take effect after a restart.{' '}
            {data.restartable ? (
              <button type="button" className="primary" disabled={restarting} onClick={restart}>
                {restarting ? 'Restarting…' : 'Restart now'}
              </button>
            ) : (
              'Restart the server process.'
            )}
          </div>
        )}
        <div className="tabs">
          <button
            type="button"
            className={tab === 'config' ? 'on' : ''}
            onClick={() => setTab('config')}
          >
            Config
          </button>
          <button
            type="button"
            className={tab === 'plugins' ? 'on' : ''}
            onClick={() => setTab('plugins')}
          >
            Plugins
          </button>
          {tab === 'plugins' && (
            <input
              className="filter"
              placeholder="Filter…"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
          )}
        </div>
        {!data && !error && <div className="hint">Loading…</div>}
        {data && tab === 'plugins' && (
          <>
            <p className="hint">
              Saved in <code>{data.configPath}</code>. Click a plugin to edit its settings; llm and
              the sandbox plugins have theirs in the Config tab.
            </p>
            <RuntimeSummary rc={data.runtimeConfig} path={data.configPath} />
            {plugins.map((p) => (
              <PluginCard
                key={p.id}
                p={p}
                writable={data.writable}
                onSaved={load}
                focused={p.id === focus}
                sandboxRestartable={data.sandboxRestartable}
                onOpenSection={openSection}
              />
            ))}
          </>
        )}
        {data && tab === 'config' && (
          <ConfigTab
            data={data}
            onSaved={load}
            section={section}
            onSection={openSection}
            extras={llm ? { Provider: llm } : {}}
          />
        )}
      </div>
    </div>
  )
}
