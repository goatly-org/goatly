import fs from "node:fs"
import path from "node:path"
import { parseSync } from "../utils/parser"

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

export interface StaticExports {
  /**
   * The names the module exports, ESM (`export const a`, `export { a as b }`) or CommonJS
   * (`exports.a =`, `module.exports = { a }`, `Object.defineProperty(exports, "a", …)`), plus the
   * keys of an object literal exported as `default`, which the runtime treats as the module's APIs
   * (`normalizePluginModule` in runtime/api-runner.ts).
   */
  names: string[]
  /**
   * The module may export more than `names`, which static analysis cannot know: `export *`,
   * `module.exports = require(…)`, `Object.assign(exports, …)`, the re-export loops of Babel and
   * TypeScript, a `default` export that may be an object (its keys count as APIs), a file that
   * cannot be read or parsed. Callers that must know every API the module implements have to
   * assume all of them then.
   */
  unknown: boolean
}

/**
 * Statically detects the exported names of an ESM or CommonJS module without running it.
 * Used for gatsby-browser / gatsby-ssr files which import React, CSS etc., and for the
 * exports of page components. `code` is the module's source when the caller already read it.
 */
export function analyzeStaticExports(file: string, code?: string): StaticExports {
  if (code === undefined) {
    try {
      code = fs.readFileSync(file, "utf8")
    } catch {
      return { names: [], unknown: true }
    }
  }
  let program: any
  let unknown = false
  try {
    const result = parseSync(file, code, { lang: sourceLang(file) })
    program = result.program
    if (result.errors.length) unknown = true
  } catch {
    return { names: [], unknown: true }
  }
  const names = new Set<string>()
  for (const stmt of program.body) {
    if (stmt.type === "ExportNamedDeclaration") {
      const decl = stmt.declaration
      if (decl?.type === "FunctionDeclaration" || decl?.type === "ClassDeclaration") {
        if (decl.id) names.add(decl.id.name)
      } else if (decl?.type === "VariableDeclaration") {
        for (const d of decl.declarations) {
          if (d.id.type === "Identifier") names.add(d.id.name)
          else unknown = true // export const { a, b } = apis
        }
      }
      for (const spec of stmt.specifiers ?? []) {
        names.add(spec.exported.name ?? spec.exported.value)
      }
    } else if (stmt.type === "ExportAllDeclaration") {
      if (stmt.exported) names.add(stmt.exported.name ?? stmt.exported.value)
      else unknown = true // export * from "./apis"
    } else if (stmt.type === "ExportDefaultDeclaration") {
      // export default { onClientEntry }: its keys; export default apis: may be an object
      if (!isFunctionOrClass(stmt.declaration) && !collectObjectKeys(stmt.declaration, names))
        unknown = true
    } else if (stmt.type === "TSExportAssignment") {
      unknown = true // export = apis
    }
  }
  // (a module that never mentions `exports` has no CommonJS exports)
  if (code.includes("exports") && !collectCjs(program, names)) unknown = true
  // a default export from elsewhere (`export { a as default }`, `exports.default = …`) may be an
  // object, whose keys are APIs too
  if (names.has("default")) unknown = true
  return { names: [...names], unknown }
}

/** The names `analyzeStaticExports` finds (maybe not all of them, see `StaticExports.unknown`). */
export function getStaticExports(file: string, code?: string): string[] {
  return analyzeStaticExports(file, code).names
}

/** `expr` without TypeScript's type-only wrappers (`x as T`, `x satisfies T`, `x!`) and parentheses */
function unwrap(expr: any): any {
  while (
    expr?.type === "TSAsExpression" ||
    expr?.type === "TSSatisfiesExpression" ||
    expr?.type === "TSNonNullExpression" ||
    expr?.type === "ParenthesizedExpression"
  )
    expr = expr.expression
  return expr
}

function isFunctionOrClass(node: any): boolean {
  const type = unwrap(node)?.type
  return (
    type === "FunctionDeclaration" ||
    type === "FunctionExpression" ||
    type === "ArrowFunctionExpression" ||
    type === "ClassDeclaration" ||
    type === "ClassExpression"
  )
}

/** a property name known without running the code: `a` or `"a"` (not `[a]`) */
function staticKey(node: any, computed: boolean): string | undefined {
  if (!computed && node?.type === "Identifier") return node.name
  if (node?.type === "Literal" && typeof node.value === "string") return node.value
  return undefined
}

/** Adds the keys of an object literal; false when `expr` is none or has keys only known at runtime. */
function collectObjectKeys(expr: any, names: Set<string>): boolean {
  expr = unwrap(expr)
  if (expr?.type !== "ObjectExpression") return false
  const keys: string[] = []
  for (const p of expr.properties) {
    const key = p.type === "Property" ? staticKey(p.key, p.computed) : undefined
    if (key === undefined) return false // { ...apis }, { [name]: fn }
    keys.push(key)
  }
  for (const key of keys) names.add(key)
  return true
}

/** `exports` or `module.exports` */
function isExportsObject(node: any): boolean {
  if (node?.type === "Identifier") return node.name === "exports"
  return (
    node?.type === "MemberExpression" &&
    node.object?.type === "Identifier" &&
    node.object.name === "module" &&
    staticKey(node.property, node.computed) === "exports"
  )
}

function isObjectDefineProperty(callee: any): boolean {
  return (
    callee?.type === "MemberExpression" &&
    callee.object?.type === "Identifier" &&
    callee.object.name === "Object" &&
    staticKey(callee.property, callee.computed) === "defineProperty"
  )
}

/**
 * CommonJS exports: adds the names of `exports.a = …`, `module.exports.a = …`,
 * `module.exports = { a, b }` and `Object.defineProperty(exports, "a", …)` anywhere in the module.
 * Every `exports.a` counts, not only the left side of an assignment: it can also be assigned in a
 * destructuring pattern (`({ a: exports.a } = apis)`) or a `for…of` head, and a module that reads
 * it usually exported it. Returns false when `exports` / `module.exports` is used in any other way,
 * which may export more: `module.exports = require(…)`, `Object.assign(exports, …)`,
 * `exports[key]`, `__exportStar(m, exports)`, `typeof exports`, a function parameter named
 * `exports`, … `exports = …` only rebinds the variable: it exports nothing.
 */
function collectCjs(program: any, names: Set<string>): boolean {
  let known = true
  const visitAll = (nodes: any[]) => {
    for (const node of nodes) if (node !== null && typeof node === "object") visit(node)
  }
  // (on to the end: the names found matter even when there may be more)
  const visit = (node: any): void => {
    if (Array.isArray(node)) return visitAll(node)
    switch (node.type) {
      case "Identifier":
        if (node.name === "exports") known = false
        return
      case "AssignmentExpression": {
        const left = node.left
        if (isExportsObject(left)) {
          // exports = … only rebinds the variable; module.exports = { a, b }
          if (left.type !== "Identifier" && !collectObjectKeys(node.right, names)) known = false
          return visit(node.right)
        }
        break
      }
      case "CallExpression":
        if (isObjectDefineProperty(node.callee) && isExportsObject(node.arguments[0])) {
          const name = staticKey(node.arguments[1], true)
          if (name === undefined) known = false // Object.defineProperty(exports, key, …)
          else names.add(name)
          return visitAll(node.arguments.slice(1))
        }
        break
      case "MemberExpression":
        if (isExportsObject(node)) {
          known = false // module.exports used as a value
          return
        }
        if (isExportsObject(node.object)) {
          // exports.a (assigned or read, see above); exports[key]
          const name = staticKey(node.property, node.computed)
          if (name === undefined) known = false
          else names.add(name)
        } else visit(node.object)
        // (not a reference: the property of a.exports)
        if (node.computed) visit(node.property)
        return
      case "Property":
      case "MethodDefinition":
      case "PropertyDefinition":
        // not a reference: the key of { exports: … }
        if (node.computed) visit(node.key)
        if (node.value) visit(node.value)
        return
    }
    for (const key in node) {
      const value = node[key]
      if (value !== null && typeof value === "object") visit(value)
    }
  }
  visit(program)
  return known
}

/** True when a file uses CommonJS exports and no ESM syntax. */
export function isCommonJsSource(code: string): boolean {
  const hasEsm = /^\s*(import\s|export\s)/m.test(code)
  if (hasEsm) return false
  return /\b(module\.exports|exports\.[\w$]+\s*=|require\s*\()/.test(code)
}
