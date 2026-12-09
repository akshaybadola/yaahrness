/**
 * Small helpers with no React and no browser APIs (tests import them under Node).
 *
 * Example:
 *   const byKind = dict<Renderer>()      // no prototype: byKind['constructor'] is undefined
 *   own(LANG, args.language)             // LANG's own value, or undefined
 */

/**
 * A map keyed by names from plugins and the model (event kinds, panel ids, tool names, command
 * names): no prototype, so `constructor` or `__proto__` finds nothing. With `{}`, a tool call named
 * `constructor` found `Object` as its tool card list and broke the page.
 */
export const dict = <T>(): Record<string, T> => Object.create(null) as Record<string, T>

/** `obj[key]` if it is an own property, else undefined (no inherited `constructor`, `toString`). */
export function own<T>(obj: Readonly<Record<string, T>>, key: unknown): T | undefined {
  return typeof key === 'string' && Object.prototype.hasOwnProperty.call(obj, key)
    ? obj[key]
    : undefined
}
