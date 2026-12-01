/**
 * Tiny DOM helper shared by the sandbox-git browser modules (no framework, no build step).
 *
 * Example:
 *   h('button', { class: 'x', onclick: go }, 'Apply')
 */

/**
 * Create an element with attributes / event handlers and children.
 *
 * @param {string} tag
 * @param {object} [attrs]  `on*` keys become listeners, `style` a cssText string
 * @param {...(Node|string|null|false)} kids
 * @returns {HTMLElement}
 */
export function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) {
      continue
    }
    if (k.startsWith('on')) {
      el.addEventListener(k.slice(2), v)
    } else if (k === 'style') {
      el.style.cssText = v
    } else {
      el.setAttribute(k, v === true ? '' : v)
    }
  }
  for (const kid of kids.flat()) {
    if (kid !== null && kid !== undefined && kid !== false) {
      el.append(kid)
    }
  }
  return el
}

/** POST JSON to a route with the API token; resolves the parsed body, throws its `error`. */
export async function post(api, path, body) {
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
export async function get(api, path) {
  const r = await api.fetch(path)
  const j = await r.json().catch(() => ({}))
  if (!r.ok || j.error) {
    throw new Error(j.error || `HTTP ${r.status}`)
  }
  return j
}

export const MONO = 'font:12px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace'
