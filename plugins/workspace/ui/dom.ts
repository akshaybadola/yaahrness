/**
 * Tiny DOM helper shared by the workspace browser modules (no framework, no build step).
 *
 * Example:
 *   h('button', { class: 'x', onclick: go }, 'Apply')
 */
import type { UiApi } from '../../../sdk/ui.ts'

/* eslint-disable @typescript-eslint/no-explicit-any -- JSON from the plugin's own routes */

/** Attributes: `on*` keys are listeners, `style` a cssText string; null/undefined/false are skipped. */
type Attrs = Record<string, unknown>
type Kid = Node | string | null | undefined | false

/**
 * Create an element with attributes / event handlers and children.
 */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Attrs | null = {},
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

/** POST JSON to a route with the API token; resolves the parsed body, throws its `error`. */
export async function post<T = any>(api: UiApi, path: string, body: unknown): Promise<T> {
  const r = await api.fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const j = await r.json().catch(() => ({}))
  if (!r.ok || j.error) {
    throw new Error(j.error || `HTTP ${r.status}`)
  }
  return j
}

/** GET JSON with the API token. */
export async function get<T = any>(api: UiApi, path: string): Promise<T> {
  const r = await api.fetch(path)
  const j = await r.json().catch(() => ({}))
  if (!r.ok || j.error) {
    throw new Error(j.error || `HTTP ${r.status}`)
  }
  return j
}

export const MONO = 'font:12px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace'

/** PUT JSON with the API token; resolves the parsed body, throws its `error`. */
export async function put<T = any>(api: UiApi, path: string, body: unknown): Promise<T> {
  const r = await api.fetch(path, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const j = await r.json().catch(() => ({}))
  if (!r.ok || j.error) {
    throw new Error(j.error || `HTTP ${r.status}`)
  }
  return j
}

/** DELETE with the API token; throws the body's `error`. */
export async function del(api: UiApi, path: string): Promise<void> {
  const r = await api.fetch(path, { method: 'DELETE' })
  const j = await r.json().catch(() => ({}))
  if (!r.ok || j.error) {
    throw new Error(j.error || `HTTP ${r.status}`)
  }
}
