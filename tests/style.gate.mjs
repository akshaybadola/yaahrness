/**
 * Style gate: formatting, one statement per line, a header comment with an example in every
 * module, and a doc comment on every named function. JavaScript and TypeScript: `.ts`/`.tsx`
 * files are checked after their types are blanked out (tests/ts-erase.mjs keeps every line and
 * column), so the same rules apply to both. Not part of `npm test` (PLAN.md, style enforcement):
 * run it with `npm run lint:style`.
 *
 * Example (what a passing module looks like):
 *   // File starts with a block comment that contains "Example:"
 *   /** Add two numbers. *\/
 *   export function add(a, b) { return a + b }
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import * as acorn from 'acorn'
import jsx from 'acorn-jsx'
import { REPO } from './helpers.mjs'
import { eraseTypes } from './ts-erase.mjs'

const Parser = acorn.Parser.extend(jsx())
const ROOTS = ['sdk', 'kernel', 'plugins', 'tests', 'sandbox', 'examples', 'gateway']
const SKIP = new Set(['node_modules', 'dist', 'harness-data', 'vendor'])

/** Recursively list source files (js, mjs, jsx, ts, tsx) under a directory. */
function listSources(dir) {
  const out = []
  if (!fs.existsSync(dir)) {
    return out
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) {
      continue
    }
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...listSources(full))
    } else if (/\.(js|mjs|jsx|ts|tsx)$/.test(entry.name) || full.endsWith('tests/bin/podman')) {
      out.push(full)
    }
  }
  return out
}

const FILES = ROOTS.flatMap((root) => listSources(path.join(REPO, root)))

/** Parse a source file, keeping comments and positions (TypeScript: types blanked first). */
function parse(file) {
  let text = fs.readFileSync(file, 'utf8').replace(/^#!.*\n/, '\n')
  if (/\.tsx?$/.test(file)) {
    text = eraseTypes(text, file)
  }
  const comments = []
  const ast = Parser.parse(text, {
    ecmaVersion: 'latest',
    sourceType: file.endsWith('podman') ? 'script' : 'module',
    allowReturnOutsideFunction: true,
    locations: true,
    onComment: comments,
  })
  return { text, ast, comments }
}

/** Visit every node of an AST. */
function walk(node, visit, parent = null) {
  if (!node || typeof node.type !== 'string') {
    return
  }
  visit(node, parent)
  for (const key of Object.keys(node)) {
    const value = node[key]
    if (Array.isArray(value)) {
      value.forEach((child) => walk(child, visit, node))
    } else if (value && typeof value.type === 'string') {
      walk(value, visit, node)
    }
  }
}

test('all sources are formatted with prettier', () => {
  const bin = path.join(REPO, 'node_modules/.bin/prettier')
  const files = FILES.filter((f) => !f.endsWith('podman'))
  execFileSync(bin, ['--check', ...files], { cwd: REPO, stdio: 'pipe' })
})

test('python files are formatted with black (skipped when black is not installed)', (t) => {
  const pyFiles = []
  for (const root of ROOTS) {
    const walkDir = (dir) => {
      if (!fs.existsSync(dir)) {
        return
      }
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (SKIP.has(entry.name)) {
          continue
        }
        if (entry.isDirectory()) {
          walkDir(full)
        } else if (entry.name.endsWith('.py')) {
          pyFiles.push(full)
        }
      }
    }
    walkDir(path.join(REPO, root))
  }
  try {
    execFileSync('black', ['--version'], { stdio: 'pipe' })
  } catch {
    t.skip('black is not installed')
    return
  }
  execFileSync('black', ['--check', '-q', '-l', '100', ...pyFiles], { stdio: 'pipe' })
})

test('every module starts with a header comment that contains an Example', () => {
  const missing = []
  for (const file of FILES) {
    const { comments } = parse(file)
    const first = comments[0]
    const ok = first && first.type === 'Block' && /Example/i.test(first.value)
    if (!ok) {
      missing.push(path.relative(REPO, file))
    }
  }
  assert.deepEqual(missing, [], 'modules without a header comment containing "Example"')
})

/**
 * Find named functions that lack a doc comment.
 *
 * Rules: a function is "named" when it is a declaration, a class/object method or is assigned to a
 * variable or property. The doc comment (a block comment) must end on the line above it (above the
 * `export` / `const` line for exported ones). Exempt: callbacks passed inline, and one-line arrow
 * functions that are nested inside another function (tiny helpers like `const id = (x) => x`), and
 * functions nested inside other functions in test files.
 *
 * @param {string} file
 * @returns {string[]} "path:line name" entries
 */
function undocumentedFunctions(file) {
  const { ast, comments } = parse(file)
  const rel = path.relative(REPO, file)
  const docEnds = new Set(comments.filter((c) => c.type === 'Block').map((c) => c.loc.end.line))
  const found = []
  const stack = []

  /** Visit a node while tracking how many functions enclose it. */
  function visit(node, parent) {
    if (!node || typeof node.type !== 'string') {
      return
    }
    const isFn = /^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/.test(
      node.type,
    )
    if (isFn) {
      const named =
        node.type === 'FunctionDeclaration' ||
        (parent &&
          /^(VariableDeclarator|Property|MethodDefinition|AssignmentExpression)$/.test(parent.type))
      const oneLine = node.loc.start.line === node.loc.end.line
      const tinyHelper = oneLine && stack.length > 0 && parent?.type !== 'MethodDefinition'
      // inside test files only top-level helpers need a doc (inline tool stubs and callbacks do not)
      const inlineTestStub = rel.startsWith('tests/') && stack.length > 0
      if (named && !tinyHelper && !inlineTestStub) {
        const anchor = node.type === 'FunctionDeclaration' ? node : parent
        let line = anchor.loc.start.line
        const first = stack.exportLine?.get(anchor)
        line = first || line
        if (!docEnds.has(line - 1)) {
          found.push(
            `${rel}:${line} ${node.id?.name || parent?.key?.name || parent?.id?.name || ''}`,
          )
        }
      }
      stack.push(node)
    }
    for (const key of Object.keys(node)) {
      const value = node[key]
      if (Array.isArray(value)) {
        value.forEach((child) => visit(child, node))
      } else if (value && typeof value.type === 'string') {
        visit(value, node)
      }
    }
    if (isFn) {
      stack.pop()
    }
  }

  // exported declarations: the doc comment sits above the `export` keyword
  stack.exportLine = new Map()
  for (const stmt of ast.body) {
    if (/^Export(Named|Default)Declaration$/.test(stmt.type) && stmt.declaration) {
      const decl = stmt.declaration
      if (decl.type === 'VariableDeclaration') {
        decl.declarations.forEach((d) => stack.exportLine.set(d, stmt.loc.start.line))
      } else {
        stack.exportLine.set(decl, stmt.loc.start.line)
      }
    }
  }
  visit(ast, null)
  return found
}

/**
 * Find lines that contain more than one statement.
 *
 * @param {string} file
 * @returns {string[]} "path:line" entries
 */
function crowdedLines(file) {
  const { ast, text } = parse(file)
  /** Line where a statement's code ends; a closing `;` on the next line (prettier's guard) is not code. */
  const codeEnd = (stmt) => {
    let i = stmt.end - 1
    if (text[i] !== ';') {
      return stmt.loc.end.line
    }
    i--
    while (i > stmt.start && /\s/.test(text[i])) {
      i--
    }
    return text.slice(0, i + 1).split('\n').length
  }
  const rel = path.relative(REPO, file)
  const found = []
  walk(ast, (node) => {
    if (node.type !== 'BlockStatement' && node.type !== 'Program') {
      return
    }
    let lastLine = -1
    for (const stmt of node.body) {
      // a lone `;` is prettier's guard before a line starting with `(` or `[` (no semicolons)
      if (stmt.type === 'EmptyStatement') {
        continue
      }
      if (stmt.loc.start.line === lastLine) {
        found.push(`${rel}:${stmt.loc.start.line}`)
      }
      lastLine = codeEnd(stmt)
    }
  })
  return found
}

/**
 * Find if/for/while bodies written without braces (they hide a second statement on the line).
 *
 * @param {string} file
 * @returns {string[]} "path:line" entries
 */
function bracelessBodies(file) {
  const { ast } = parse(file)
  const rel = path.relative(REPO, file)
  const found = []
  walk(ast, (node) => {
    const bodies = []
    if (node.type === 'IfStatement') {
      bodies.push(node.consequent)
      if (node.alternate && node.alternate.type !== 'IfStatement') {
        bodies.push(node.alternate)
      }
    } else if (/^(For|ForIn|ForOf|While|DoWhile)Statement$/.test(node.type)) {
      bodies.push(node.body)
    }
    for (const body of bodies) {
      if (body.type !== 'BlockStatement') {
        found.push(`${rel}:${body.loc.start.line}`)
      }
    }
  })
  return found
}

test('every named function has a doc comment', () => {
  const missing = FILES.flatMap(undocumentedFunctions)
  assert.deepEqual(missing, [], 'functions without a doc comment')
})

test('one statement per line, and always braces after if/for/while', () => {
  assert.deepEqual(FILES.flatMap(crowdedLines), [], 'lines with more than one statement')
  assert.deepEqual(FILES.flatMap(bracelessBodies), [], 'bodies without braces')
})
