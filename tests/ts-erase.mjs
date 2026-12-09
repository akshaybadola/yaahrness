/**
 * Erase TypeScript syntax from a `.ts`/`.tsx` source so a JavaScript parser (acorn, acorn-jsx) can
 * read it, keeping every position: type-only text is replaced by spaces, newlines stay, so lines
 * and columns of the remaining code and comments are unchanged. Used by the style gate
 * (tests/style.gate.mjs) to run its JavaScript checks on TypeScript files. Node's
 * `stripTypeScriptTypes` does the same but cannot read `.tsx`.
 *
 * Erased: type annotations (`: T`, return types, type predicates), `?` and `!` on declarations,
 * non-null `x!`, `as T` / `satisfies T`, `<T>` type parameters and arguments, `interface` / `type`
 * / `declare` statements, `import type` / `export type` and inline `type` specifiers,
 * `implements`, accessibility / `readonly` / `abstract` / `override` modifiers, overload
 * signatures, index signatures and `this` parameters.
 *
 * Example:
 *   eraseTypes('const n: number = f<string>(x as any)\n', 'a.ts')
 *   // 'const n         = f        (x       )\n'
 */
import ts from 'typescript'

/** Modifiers that exist only in TypeScript. */
const TS_MODIFIERS = new Set([
  ts.SyntaxKind.PublicKeyword,
  ts.SyntaxKind.PrivateKeyword,
  ts.SyntaxKind.ProtectedKeyword,
  ts.SyntaxKind.ReadonlyKeyword,
  ts.SyntaxKind.AbstractKeyword,
  ts.SyntaxKind.OverrideKeyword,
  ts.SyntaxKind.DeclareKeyword,
])

/**
 * The source with TypeScript-only text blanked (same length, same line breaks).
 *
 * @param text  the file's contents
 * @param file  its name: `.tsx` parses JSX
 */
export function eraseTypes(text, file) {
  const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind)
  const out = text.split('')

  /** Blank `[from, to)`, keeping line breaks. */
  const blank = (from, to) => {
    for (let i = from; i < to; i++) {
      if (out[i] !== '\n' && out[i] !== '\r') {
        out[i] = ' '
      }
    }
  }
  /** Blank a whole node (from its first token, so a doc comment above it stays). */
  const blankNode = (node) => blank(node.getStart(sf), node.end)
  /** Position of the next `ch` at or after `i`, skipping whitespace and commas. */
  const forward = (i, ch) => {
    while (i < text.length && text[i] !== ch) {
      i++
    }
    return i
  }
  /** Position of the previous `ch` before `i`. */
  const back = (i, ch) => {
    i--
    while (i >= 0 && text[i] !== ch) {
      i--
    }
    return i
  }
  /** Blank `: T` of a declaration: from the colon before the type to the end of the type. */
  const blankAnnotation = (type) => blank(back(type.getStart(sf), ':'), type.end)
  /** Blank `<…>` around a type parameter or type argument list. */
  const blankAngles = (list) => {
    if (list?.length) {
      blank(back(list.pos, '<'), forward(list.end, '>') + 1)
    }
  }
  /** Blank a list element and one comma next to it. */
  const blankListItem = (node, list) => {
    const i = list.indexOf(node)
    if (i < list.length - 1) {
      blank(node.getStart(sf), list[i + 1].getStart(sf))
    } else if (i > 0) {
      blank(list[i - 1].end, node.end)
    } else {
      blankNode(node)
    }
  }

  /** Visit a node: blank what is TypeScript, recurse into what is JavaScript. */
  function visit(node) {
    switch (node.kind) {
      case ts.SyntaxKind.InterfaceDeclaration:
      case ts.SyntaxKind.TypeAliasDeclaration:
      case ts.SyntaxKind.IndexSignature:
        return blankNode(node)
      case ts.SyntaxKind.ImportDeclaration:
        if (node.importClause?.isTypeOnly) {
          return blankNode(node)
        }
        break
      case ts.SyntaxKind.ExportDeclaration:
        if (node.isTypeOnly) {
          return blankNode(node)
        }
        break
      case ts.SyntaxKind.ImportSpecifier:
      case ts.SyntaxKind.ExportSpecifier:
        if (node.isTypeOnly) {
          return blankListItem(node, node.parent.elements)
        }
        break
      case ts.SyntaxKind.HeritageClause:
        if (node.token === ts.SyntaxKind.ImplementsKeyword) {
          return blankNode(node)
        }
        break
      case ts.SyntaxKind.AsExpression:
      case ts.SyntaxKind.SatisfiesExpression:
        visit(node.expression)
        return blank(node.expression.end, node.end)
      case ts.SyntaxKind.TypeAssertionExpression:
        blank(node.getStart(sf), node.expression.getStart(sf))
        return visit(node.expression)
      case ts.SyntaxKind.NonNullExpression:
        visit(node.expression)
        return blank(node.expression.end, node.end)
      case ts.SyntaxKind.ExpressionWithTypeArguments:
        blankAngles(node.typeArguments)
        return visit(node.expression)
      default:
        break
    }
    // declarations TypeScript drops entirely: `declare …`, overload signatures, abstract members
    if (ts.canHaveModifiers(node)) {
      const mods = ts.getModifiers(node) || []
      if (mods.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)) {
        return blankNode(node)
      }
      if (mods.some((m) => m.kind === ts.SyntaxKind.AbstractKeyword) && !ts.isClassLike(node)) {
        return blankNode(node)
      }
      for (const m of mods) {
        if (TS_MODIFIERS.has(m.kind)) {
          blank(m.getStart(sf), m.end)
        }
      }
    }
    if (
      (ts.isFunctionDeclaration(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isConstructorDeclaration(node)) &&
      !node.body
    ) {
      return blankNode(node)
    }
    if (ts.isParameter(node) && ts.isIdentifier(node.name) && node.name.text === 'this') {
      return blankListItem(node, node.parent.parameters)
    }
    if (node.typeParameters) {
      blankAngles(node.typeParameters)
    }
    if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && node.typeArguments) {
      blankAngles(node.typeArguments)
    }
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && node.typeArguments) {
      blankAngles(node.typeArguments)
    }
    if (ts.isTaggedTemplateExpression(node) && node.typeArguments) {
      blankAngles(node.typeArguments)
    }
    if (
      node.questionToken &&
      (ts.isParameter(node) || ts.isPropertyDeclaration(node) || ts.isMethodDeclaration(node))
    ) {
      blank(node.questionToken.getStart(sf), node.questionToken.end)
    }
    if (node.exclamationToken) {
      blank(node.exclamationToken.getStart(sf), node.exclamationToken.end)
    }
    if (node.type && !ts.isTypeNode(node) && !ts.isTypeOperatorNode(node)) {
      blankAnnotation(node.type)
    }
    ts.forEachChild(node, (child) => {
      // types hold no JavaScript (their text is blanked by the annotation or the angles around)
      const type = ts.isTypeNode(child) && !ts.isExpressionWithTypeArguments(child)
      if (!type && !ts.isTypeParameterDeclaration(child)) {
        visit(child)
      }
    })
  }

  visit(sf)
  return out.join('')
}
