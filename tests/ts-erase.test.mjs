/**
 * Tests for the style gate's TypeScript eraser (tests/ts-erase.mjs): positions are kept, and
 * every TypeScript file in the repo erases to JavaScript that acorn parses, with the same tokens
 * as Node's own type stripping (for .ts; .tsx only parses, Node cannot strip it).
 *
 * Example:
 *   node --test tests/ts-erase.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { stripTypeScriptTypes } from 'node:module'
import * as acorn from 'acorn'
import jsx from 'acorn-jsx'
import { eraseTypes } from './ts-erase.mjs'
import { REPO } from './helpers.mjs'

const Parser = acorn.Parser.extend(jsx())
const SKIP = new Set(['node_modules', 'dist', 'vendor', 'harness-data'])

/** Every .ts/.tsx file under a directory. */
function tsFiles(dir) {
  const out = []
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name)
    if (SKIP.has(e.name)) {
      continue
    }
    if (e.isDirectory()) {
      out.push(...tsFiles(full))
    } else if (/\.tsx?$/.test(e.name) && !e.name.endsWith('.d.ts')) {
      out.push(full)
    }
  }
  return out
}

/** Tokens of a JavaScript text, for comparing two erasers (whitespace and `;` ignored). */
const tokens = (js) => js.replace(/[\s;]+/g, ' ').trim()

test('erases TypeScript syntax and keeps lines and columns', () => {
  const src = [
    "import type { A } from './a.ts'",
    "import { type B, c } from './c.ts'",
    'interface I {',
    '  x: number',
    '}',
    'export type T = string | number',
    'export function f<T extends object>(a: T, b?: number, ...r: string[]): T | null {',
    '  const m = new Map<string, Array<[number, number | null]>>()',
    '  return (a as unknown as T) ?? m.get(r[0]!)! satisfies unknown',
    '}',
    'abstract class K<V> extends Base<V> implements I {',
    '  private readonly x: number = 1',
    '  declare y: string',
    '  z?: string',
    '  abstract w(): void',
    '  over(a: string): void',
    '  over(a: unknown) {}',
    '}',
    'const g = <U,>(u: U): u is U => !!u',
    '',
  ].join('\n')
  const out = eraseTypes(src, 'x.ts')
  assert.equal(out.length, src.length)
  assert.equal(out.split('\n').length, src.split('\n').length)
  assert.equal(tokens(out), tokens(stripTypeScriptTypes(src)))
  Parser.parse(out, { ecmaVersion: 'latest', sourceType: 'module' })
  // code keeps its column: `return` on line 9
  assert.equal(out.split('\n')[8].indexOf('return'), src.split('\n')[8].indexOf('return'))
})

test('.tsx: JSX stays, types go', () => {
  const src = [
    "import type { FC } from 'react'",
    'export const C: FC<{ n: number }> = ({ n }: { n: number }) => (',
    '  <div title={String(n as number)}>{n}</div>',
    ')',
    '',
  ].join('\n')
  const out = eraseTypes(src, 'x.tsx')
  assert.doesNotMatch(out, /FC|number/)
  assert.match(out, /<div title=\{String\(n\s+\)\}>\{n\}<\/div>/)
  Parser.parse(out, { ecmaVersion: 'latest', sourceType: 'module' })
})

test("every TypeScript file in the repo erases to parseable JavaScript (Node's tokens for .ts)", () => {
  const files = ['sdk', 'kernel', 'plugins', 'tests', 'sandbox', 'examples']
    .map((d) => path.join(REPO, d))
    .filter((d) => fs.existsSync(d))
    .flatMap(tsFiles)
  assert.ok(files.length > 50, `found ${files.length} files`)
  const bad = []
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8')
    const out = eraseTypes(src, f)
    try {
      Parser.parse(out, { ecmaVersion: 'latest', sourceType: 'module' })
    } catch (e) {
      bad.push(`${path.relative(REPO, f)}: ${e.message}`)
      continue
    }
    if (out.length !== src.length) {
      bad.push(`${path.relative(REPO, f)}: length changed`)
    } else if (f.endsWith('.ts') && tokens(out) !== tokens(stripTypeScriptTypes(src))) {
      bad.push(`${path.relative(REPO, f)}: differs from Node's type stripping`)
    }
  }
  assert.deepEqual(bad, [])
})
