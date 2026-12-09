/**
 * A plugin-contributed icon (ui.panel / ui.toolbar `icon`): inline SVG markup ("<svg …>…</svg>",
 * drawn in currentColor so it follows the theme) or a short text/emoji. SVG is parsed and stripped
 * of scripts, event handlers and external links before it is inserted.
 *
 * Example:
 *   <Icon icon='<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/></svg>' />
 *   <Icon icon="🔎" fallback="P" />
 */
import { useMemo } from 'react'

const cache = new Map<string, string>()

/**
 * Clean SVG markup, sized 16×16 and stroked in currentColor unless it says otherwise.
 *
 * @returns safe markup, or '' when it is not a single <svg> element
 */
export function cleanSvg(src: string): string {
  const hit = cache.get(src)
  if (hit !== undefined) {
    return hit
  }
  let out = ''
  try {
    const doc = new DOMParser().parseFromString(src, 'image/svg+xml')
    const svg = doc.documentElement
    if (svg.nodeName === 'svg' && !doc.querySelector('parsererror')) {
      for (const bad of svg.querySelectorAll('script, foreignObject, iframe, object, embed')) {
        bad.remove()
      }
      for (const n of [svg, ...svg.querySelectorAll('*')]) {
        for (const a of [...n.attributes]) {
          const v = a.value.trim().toLowerCase()
          if (/^on/i.test(a.name) || (/href$/i.test(a.name) && !v.startsWith('#'))) {
            n.removeAttribute(a.name)
          }
        }
      }
      const defaults = {
        width: '16',
        height: '16',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '2',
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
        'aria-hidden': 'true',
      }
      for (const [k, v] of Object.entries(defaults)) {
        if (!svg.hasAttribute(k)) {
          svg.setAttribute(k, v)
        }
      }
      out = new XMLSerializer().serializeToString(svg)
    }
  } catch {
    out = ''
  }
  cache.set(src, out)
  return out
}
/** The icon: cleaned SVG, else the text (or the fallback), else nothing. */
export default function Icon({
  icon,
  fallback = '',
  className = 'icon',
}: {
  icon?: string | undefined
  fallback?: string
  className?: string
}) {
  const svg = useMemo(
    () => (typeof icon === 'string' && icon.trimStart().startsWith('<svg') ? cleanSvg(icon) : ''),
    [icon],
  )
  if (svg) {
    return <span className={className} dangerouslySetInnerHTML={{ __html: svg }} />
  }
  const text = (typeof icon === 'string' && !icon.trimStart().startsWith('<') && icon) || fallback
  return text ? <span className={className}>{text}</span> : null
}
