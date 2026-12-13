/**
 * Tiny DOM and request helpers for the mandates browser modules (no framework, no build step).
 *
 * Example:
 *   h('button', { onclick: go }, 'Approve')
 *   toYaml({ tool: 'x', maxCalls: 3 })   // "tool: x\nmaxCalls: 3"
 */
import type { UiApi } from '../../../sdk/ui.ts'

/* eslint-disable @typescript-eslint/no-explicit-any -- JSON from the kernel's mandate routes */

type Kid = Node | string | null | undefined | false

/** Create an element: `on*` attributes are listeners, `style` a cssText string. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, unknown> | null = {},
  ...kids: Array<Kid | Kid[]>
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) {
      continue
    }
    if (k.startsWith('on')) {
      el.addEventListener(k.slice(2), v as EventListener)
    } else if (k === 'style') {
      el.style.cssText = String(v)
    } else {
      el.setAttribute(k, v === true ? '' : String(v))
    }
  }
  for (const kid of kids.flat() as Kid[]) {
    if (kid !== null && kid !== undefined && kid !== false) {
      el.append(kid)
    }
  }
  return el
}

/** The text of a failed kernel reply (`{error: {message}}`). */
const why = (j: any, status: number) => j?.error?.message || j?.error || `HTTP ${status}`

/** Call a mandate route; resolves the parsed body, throws the kernel's reason. */
export async function call<T = any>(
  api: UiApi,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const r = await api.fetch(path, {
    method,
    ...(body === undefined
      ? {}
      : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) {
    throw new Error(String(why(j, r.status)))
  }
  return j as T
}

/** JSON as indented YAML-ish text: what the user reads before approving (not parsed back). */
export function toYaml(v: unknown, pad = ''): string {
  if (Array.isArray(v)) {
    return v.length
      ? v
          .map((x) => {
            const s = toYaml(x, pad + '  ')
            return typeof x === 'object' && x !== null ? `${pad}- ${s.trimStart()}` : `${pad}- ${s}`
          })
          .join('\n')
      : '[]'
  }
  if (v && typeof v === 'object') {
    const e = Object.entries(v)
    return e.length
      ? e
          .map(([k, x]) =>
            typeof x === 'object' && x !== null && Object.keys(x).length
              ? `${pad}${k}:\n${toYaml(x, pad + '  ')}`
              : `${pad}${k}: ${toYaml(x, pad)}`,
          )
          .join('\n')
      : '{}'
  }
  return typeof v === 'string' && /^[\w./:@*-]+$/.test(v) ? v : JSON.stringify(v)
}

/** "in 3 h", "12 min ago": a time against now. */
export function rel(ts: number): string {
  const d = ts - Date.now() / 1000
  const a = Math.abs(d)
  const t =
    a < 5400
      ? `${Math.round(a / 60)} min`
      : a < 172800
        ? `${(a / 3600).toFixed(1)} h`
        : `${Math.round(a / 86400)} d`
  return d >= 0 ? `in ${t}` : `${t} ago`
}

export const MONO = 'font-family:ui-monospace,monospace;font-size:12px;white-space:pre-wrap'
export const BOX =
  'border:1px solid var(--border,#8884);border-radius:8px;padding:10px;margin:6px 0;font-size:13px'
