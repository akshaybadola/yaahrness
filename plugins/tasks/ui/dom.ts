/**
 * Tiny DOM and request helpers for the tasks browser modules (no framework, no build step).
 *
 * Example:
 *   h('button', { onclick: go }, 'Approve')
 */
import type { UiApi } from '../../../sdk/ui.ts'

/* eslint-disable @typescript-eslint/no-explicit-any -- JSON from the tasks routes */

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

/** Call a tasks route; resolves the parsed body, throws the server's reason. */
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
    throw new Error(String(j?.error?.message || j?.error || `HTTP ${r.status}`))
  }
  return j as T
}

/** Monospace block style. */
export const MONO = 'font-family:ui-monospace,monospace;font-size:12px;white-space:pre-wrap'
