import fs from "node:fs"
import path from "node:path"
import { parseSync } from "oxc-parser"

/**
 * oxc language of a source file. JavaScript files may contain JSX (as in Gatsby), which oxc only
 * parses when asked to: with the language taken from a .js extension a file with JSX parses to nothing.
 */
export function sourceLang(file: string): "ts" | "tsx" | "jsx" {
  const ext = path.extname(file)
  if (ext === ".ts" || ext === ".mts" || ext === ".cts") return "ts"
  if (ext === ".tsx") return "tsx"
  return "jsx"
}

/**
 * Statically detects the exported names of an ESM or CommonJS module without running it.
 * Used for gatsby-browser / gatsby-ssr files which import React, CSS etc., and for the
 * exports of page components. `code` is the module's source when the caller already read it.
 */
export function getStaticExports(file: string, code?: string): string[] {
  if (code === undefined) {
    try {
      code = fs.readFileSync(file, "utf8")
    } catch {
      return []
    }
  }
  const names = new Set<string>()
  let result
  try {
    result = parseSync(file, code, { lang: sourceLang(file) } as any)
  } catch {
    return []
  }
  const program: any = result.program
  for (const stmt of program.body) {
    if (stmt.type === "ExportNamedDeclaration") {
      const decl = stmt.declaration
      if (decl?.type === "FunctionDeclaration" || decl?.type === "ClassDeclaration") {
        if (decl.id) names.add(decl.id.name)
      } else if (decl?.type === "VariableDeclaration") {
        for (const d of decl.declarations) if (d.id.type === "Identifier") names.add(d.id.name)
      }
      for (const spec of stmt.specifiers ?? []) {
        names.add(spec.exported.name ?? spec.exported.value)
      }
    } else if (stmt.type === "ExpressionStatement") {
      collectCjs(stmt.expression, names)
    }
  }
  return [...names]
}

function collectCjs(expr: any, names: Set<string>) {
  if (expr?.type !== "AssignmentExpression") return
  const left = expr.left
  // exports.foo = / module.exports.foo =
  if (left.type === "MemberExpression" || left.type === "StaticMemberExpression") {
    const obj = left.object
    const prop = left.property
    const isExports =
      (obj.type === "Identifier" && obj.name === "exports") ||
      ((obj.type === "MemberExpression" || obj.type === "StaticMemberExpression") &&
        obj.object?.name === "module" &&
        obj.property?.name === "exports")
    if (isExports && prop?.name) names.add(prop.name)
    // module.exports = { a, b }
    if (
      obj.type === "Identifier" &&
      obj.name === "module" &&
      prop?.name === "exports" &&
      expr.right.type === "ObjectExpression"
    ) {
      for (const p of expr.right.properties) {
        if (p.key?.name) names.add(p.key.name)
        else if (p.key?.value) names.add(p.key.value)
      }
    }
  }
  if (expr.right?.type === "AssignmentExpression") collectCjs(expr.right, names)
}

/** True when a file uses CommonJS exports and no ESM syntax. */
export function isCommonJsSource(code: string): boolean {
  const hasEsm = /^\s*(import\s|export\s)/m.test(code)
  if (hasEsm) return false
  return /\b(module\.exports|exports\.[\w$]+\s*=|require\s*\()/.test(code)
}
