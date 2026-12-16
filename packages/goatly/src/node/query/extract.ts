import fs from "node:fs"
import path from "node:path"
import { glob } from "tinyglobby"
import { murmurhash } from "../utils/murmurhash"
import { slash } from "../utils/paths"
import { parseSync } from "../utils/parser"
import { sourceLang } from "../plugins/static-exports"

type GraphQLTagKind = "page" | "static" | "fragment"

export interface ExtractedTag {
  kind: GraphQLTagKind
  text: string
  /** hash used for static queries (identical to Gatsby's) */
  hash: string
  start: number
  end: number
  /** for page queries: exported variable name */
  exportName?: string
  /** a `graphql()` call (gql.tada's form) rather than a tag */
  call?: boolean
  /** names of operations/fragments in the text */
  operationNames: string[]
  fragmentNames: string[]
}

export interface FileExtractionResult {
  file: string
  tags: ExtractedTag[]
  /** the file could not be extracted */
  error?: Error
  /** `graphql()` calls that could not be extracted (the other documents of the file are) */
  callErrors?: { message: string; line: number; column: number }[]
  /** the file imports the types of the name-keyed registry (`QueryResult<"Name">`, …) */
  usesRegistry?: boolean
}

/** the types of "gatsby" that read the queries and fragments of the generated declaration file */
const REGISTRY_TYPES = new Set(["QueryResult", "QueryVariables", "FragmentResult"])
const REGISTRY_PATTERN = /\b(QueryResult|QueryVariables|FragmentResult)\b/

const GATSBY_MODULES = new Set(["gatsby", "goatly"])

/** Gatsby-compatible static query hash */
function hashQuery(text: string): string {
  return String(murmurhash(text, 0))
}

function walk(node: any, visit: (node: any, parent: any) => void, parent: any = null) {
  if (!node || typeof node !== "object") return
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit, parent)
    return
  }
  if (typeof node.type !== "string") return
  visit(node, parent)
  for (const key in node) {
    if (key === "type" || key === "start" || key === "end" || key === "loc" || key === "range")
      continue
    const value = node[key]
    if (value && typeof value === "object") walk(value, visit, node)
  }
}

function tagName(tag: any): string | undefined {
  if (tag?.type === "Identifier") return tag.name
  if (
    (tag?.type === "MemberExpression" || tag?.type === "StaticMemberExpression") &&
    tag.property?.name === "graphql"
  )
    return "graphql"
  return undefined
}

function quickNames(text: string) {
  const operationNames: string[] = []
  const fragmentNames: string[] = []
  for (const m of text.matchAll(/\b(query|fragment)\s+([_A-Za-z][_0-9A-Za-z]*)/g)) {
    if (m[1] === "query") operationNames.push(m[2]!)
    else fragmentNames.push(m[2]!)
  }
  return { operationNames, fragmentNames }
}

/** TypeScript-only wrappers of an expression (`graphql(...) as X`, `(graphql(...))!`, …) */
const EXPRESSION_WRAPPERS = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
  "ParenthesizedExpression",
  // optional chains: `Gatsby?.graphql(...)`
  "ChainExpression",
])

function unwrapExpression(node: any): any {
  while (node && EXPRESSION_WRAPPERS.has(node.type)) node = node.expression
  return node
}

/** The names a binding pattern (`a`, `{ a, b: c }`, `[a, ...b]`, `a = 1`) declares. */
function patternNames(pattern: any, out: string[] = []): string[] {
  if (!pattern || typeof pattern !== "object") return out
  switch (pattern.type) {
    case "Identifier":
      out.push(pattern.name)
      break
    case "ObjectPattern":
      for (const prop of pattern.properties ?? [])
        patternNames(prop.type === "RestElement" ? prop.argument : prop.value, out)
      break
    case "ArrayPattern":
      for (const el of pattern.elements ?? []) patternNames(el, out)
      break
    case "AssignmentPattern":
      patternNames(pattern.left, out)
      break
    case "RestElement":
      patternNames(pattern.argument, out)
      break
    case "TSParameterProperty":
      patternNames(pattern.parameter, out)
      break
  }
  return out
}

const FUNCTION_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
])
/** nodes with a scope of their own for `let`, `const`, `class` and (in modules) functions */
const BLOCK_SCOPES = new Set([
  "BlockStatement",
  "StaticBlock",
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "SwitchStatement",
  "CatchClause",
  "ClassBody",
  "TSModuleBlock",
])

/**
 * Source ranges of the scopes that declare one of `names` themselves (lexical scopes: functions,
 * blocks, `for` heads, catch clauses, …; `var` belongs to the function). A `graphql(...)` call inside
 * such a range calls that binding, not the import.
 */
function shadowingRanges(program: any, names: Set<string>): Array<[number, number]> {
  const ranges: Array<[number, number]> = []
  /** the scopes around the visited node; `fn` marks function scopes (and the program) */
  const scopes: Array<{ node: any; fn: boolean }> = [{ node: program, fn: true }]
  const declare = (declared: string[], functionScope = false) => {
    if (!declared.some((n) => names.has(n))) return
    let i = scopes.length - 1
    if (functionScope) while (!scopes[i]!.fn) i--
    // a binding of the program itself is the import (another one would be a redeclaration)
    if (i > 0) ranges.push([scopes[i]!.node.start, scopes[i]!.node.end])
  }
  const visit = (node: any, parent: any) => {
    if (!node || typeof node !== "object") return
    if (Array.isArray(node)) {
      for (const child of node) visit(child, parent)
      return
    }
    if (typeof node.type !== "string") return
    // declarations bind in the enclosing scope
    if (node.type === "VariableDeclaration")
      for (const d of node.declarations ?? []) declare(patternNames(d.id), node.kind === "var")
    if ((node.type === "FunctionDeclaration" || node.type === "ClassDeclaration") && node.id)
      declare([node.id.name])
    const isFunction = FUNCTION_TYPES.has(node.type)
    // a function's body block is the function's scope
    const isScope =
      isFunction ||
      node.type === "ClassExpression" ||
      (BLOCK_SCOPES.has(node.type) && !(FUNCTION_TYPES.has(parent?.type) && parent.body === node))
    if (isScope) {
      // (`var` in a static block or namespace belongs to it)
      scopes.push({
        node,
        fn: isFunction || node.type === "StaticBlock" || node.type === "TSModuleBlock",
      })
      if (isFunction) {
        declare((node.params ?? []).flatMap((param: any) => patternNames(param)))
        // a function expression's own name is visible inside it
        if (node.type === "FunctionExpression" && node.id) declare([node.id.name])
      }
      if (node.type === "CatchClause" && node.param) declare(patternNames(node.param))
      // a class expression's own name is visible inside it
      if (node.type === "ClassExpression" && node.id) declare([node.id.name])
    }
    for (const key in node) {
      if (key === "type" || key === "start" || key === "end" || key === "loc" || key === "range")
        continue
      const value = node[key]
      if (value && typeof value === "object") visit(value, node)
    }
    if (isScope) scopes.pop()
  }
  visit(program, null)
  return ranges
}

/**
 * Extracts the `graphql` documents of a JS/TS module using oxc: tagged templates (`graphql\`...\``,
 * Gatsby's form) and calls (`graphql(\`...\`, [fragments])`, gql.tada's form, which TypeScript can
 * type). Classification follows Gatsby: documents passed to `useStaticQuery()` /
 * `<StaticQuery query>` are static queries, other documents containing an operation are page
 * queries, and fragment-only documents are fragments.
 *
 * The call form is only recognized for a `graphql` imported from "gatsby" / "goatly" (or
 * called on a namespace or default import of them), never for the global `graphql` Gatsby also
 * accepts for tags: a `graphql()` function of another library (e.g. gql.tada's own, for a client
 * of another GraphQL API) stays untouched.
 */
export function extractFromSource(file: string, code: string): FileExtractionResult {
  if (!code.includes("graphql") && !REGISTRY_PATTERN.test(code)) return { file, tags: [] }
  let program: any
  try {
    const result = parseSync(file, code, { lang: sourceLang(file) })
    if (result.errors?.length && !result.program?.body?.length) {
      return {
        file,
        tags: [],
        error: new Error(result.errors.map((e: any) => e.message).join("\n")),
      }
    }
    program = result.program
  } catch (e) {
    return { file, tags: [], error: e as Error }
  }

  // which local names refer to gatsby's graphql (tag or function) and to the gatsby module?
  let graphqlImportedElsewhere = false
  const tagNames = new Set<string>()
  const callNames = new Set<string>()
  const moduleNames = new Set<string>()
  /** local names of gatsby's useStaticQuery and StaticQuery (they may be aliased) */
  const hookNames = new Set(["useStaticQuery"])
  const componentNames = new Set(["StaticQuery"])
  let usesRegistry = false
  for (const stmt of program.body) {
    if (stmt.type !== "ImportDeclaration") continue
    const fromGatsby = GATSBY_MODULES.has(stmt.source.value)
    for (const spec of stmt.specifiers ?? []) {
      const importedName = spec.imported?.name ?? spec.imported?.value
      // (type imports included)
      if (fromGatsby && REGISTRY_TYPES.has(importedName)) usesRegistry = true
      if (stmt.importKind === "type" || spec.importKind === "type") continue
      if (fromGatsby && importedName === "useStaticQuery") hookNames.add(spec.local.name)
      if (fromGatsby && importedName === "StaticQuery") componentNames.add(spec.local.name)
      if (
        fromGatsby &&
        (spec.type === "ImportNamespaceSpecifier" || spec.type === "ImportDefaultSpecifier")
      ) {
        moduleNames.add(spec.local.name)
        continue
      }
      const imported = spec.imported?.name ?? spec.imported?.value
      if (imported === "graphql") {
        if (fromGatsby) {
          tagNames.add(spec.local.name)
          callNames.add(spec.local.name)
        } else if (spec.local.name === "graphql") graphqlImportedElsewhere = true
      }
    }
  }
  if (!graphqlImportedElsewhere) tagNames.add("graphql")
  const shadowed = callNames.size ? shadowingRanges(program, callNames) : []

  /** `graphql(...)` calling gatsby's graphql */
  const isGraphqlCall = (node: any): boolean => {
    if (node?.type !== "CallExpression") return false
    const callee = unwrapExpression(node.callee)
    if (callee?.type === "Identifier")
      return (
        callNames.has(callee.name) &&
        !shadowed.some(([start, end]) => node.start >= start && node.start < end)
      )
    return (
      (callee?.type === "MemberExpression" || callee?.type === "StaticMemberExpression") &&
      !callee.computed &&
      callee.property?.name === "graphql" &&
      callee.object?.type === "Identifier" &&
      moduleNames.has(callee.object.name)
    )
  }
  const isGraphqlTag = (node: any): boolean => {
    if (node?.type !== "TaggedTemplateExpression") return false
    const name = tagName(node.tag)
    return !!name && (node.tag.type !== "Identifier" || tagNames.has(name))
  }
  /** a graphql document expression (tag or call), unwrapped from TypeScript wrappers */
  const documentNode = (node: any) => {
    const inner = unwrapExpression(node)
    return isGraphqlTag(inner) || isGraphqlCall(inner) ? inner : undefined
  }

  const staticTagStarts = new Set<number>()
  /** documents assigned to variables, by name (all of them, in source order) */
  const variableInits = new Map<string, any[]>()
  /** variables passed to useStaticQuery / <StaticQuery> before their declaration */
  const laterStatic = new Set<string>()
  const exportedTags = new Map<number, string>()

  walk(program, (node) => {
    if (node.type === "VariableDeclarator" && node.id?.type === "Identifier") {
      const doc = documentNode(node.init)
      if (doc) {
        const inits = variableInits.get(node.id.name) ?? []
        inits.push(doc)
        variableInits.set(node.id.name, inits)
      }
    }
    if (
      node.type === "ExportNamedDeclaration" &&
      node.declaration?.type === "VariableDeclaration"
    ) {
      // export const query = graphql`...`
      for (const d of node.declaration.declarations) {
        const doc = documentNode(d.init)
        if (doc && d.id?.type === "Identifier") exportedTags.set(doc.start, d.id.name)
      }
    }
    if (node.type === "CallExpression") {
      const callee = node.callee
      const name = callee?.type === "Identifier" ? callee.name : callee?.property?.name
      if (hookNames.has(name) && node.arguments?.[0]) markStatic(node.arguments[0])
    }
    if (node.type === "JSXOpeningElement" && componentNames.has(node.name?.name)) {
      for (const attr of node.attributes ?? []) {
        if (
          attr.type === "JSXAttribute" &&
          attr.name?.name === "query" &&
          attr.value?.type === "JSXExpressionContainer"
        ) {
          markStatic(attr.value.expression)
        }
      }
    }
  })

  function markStatic(arg: any) {
    const doc = documentNode(arg)
    if (doc) staticTagStarts.add(doc.start)
    else if (unwrapExpression(arg)?.type === "Identifier") {
      // the latest declaration so far, or the first one after (`const Query = graphql(...)` below
      // the component that uses it)
      const name = unwrapExpression(arg).name
      const init = variableInits.get(name)?.at(-1)
      if (init) staticTagStarts.add(init.start)
      else laterStatic.add(name)
    }
  }
  for (const name of laterStatic) {
    const init = variableInits.get(name)?.[0]
    if (init) staticTagStarts.add(init.start)
  }

  const tags: ExtractedTag[] = []
  const callErrors: NonNullable<FileExtractionResult["callErrors"]> = []
  let error: Error | undefined
  walk(program, (node) => {
    let text: string
    if (isGraphqlTag(node)) {
      const quasi = node.quasi
      if (quasi.expressions?.length) {
        error = new Error(
          `${file}: GraphQL tagged templates can't contain interpolations ("\${...}"). Use GraphQL fragments to share query parts.`,
        )
        return
      }
      // the raw text, as Gatsby reads it: GraphQL has its own escapes (`regex: "/a\\.b/"`)
      text = quasi.quasis.map((q: any) => q.value.raw).join("")
    } else if (isGraphqlCall(node)) {
      // (the argument's string value, as for any string and as gql.tada reads it)
      const arg = node.arguments?.[0]
      if (arg?.type === "Literal" && typeof arg.value === "string") text = arg.value
      else if (arg?.type === "TemplateLiteral" && !arg.expressions?.length)
        text = arg.quasis.map((q: any) => q.value.cooked ?? q.value.raw).join("")
      else {
        const { line, column } = lineColumn(code, node.start)
        callErrors.push({
          message: `${file}:${line}:${column}: the first argument of graphql() must be a string literal or a template literal without interpolations ("\${...}"), so that the query can be extracted at build time. Use GraphQL fragments to share query parts.`,
          line,
          column,
        })
        return
      }
    } else return
    const { operationNames, fragmentNames } = quickNames(text)
    const hasOperation =
      /^\s*(query\b|\{)/m.test(text.replace(/#[^\n]*/g, "")) || operationNames.length > 0
    let kind: GraphQLTagKind
    if (staticTagStarts.has(node.start)) kind = "static"
    else if (hasOperation) kind = "page"
    else kind = "fragment"
    tags.push({
      kind,
      text,
      ...(node.type === "CallExpression" ? { call: true } : {}),
      hash: hashQuery(text),
      start: node.start,
      end: node.end,
      exportName: exportedTags.get(node.start),
      operationNames,
      fragmentNames,
    })
  })
  return {
    file,
    tags,
    error,
    ...(callErrors.length ? { callErrors } : {}),
    ...(usesRegistry ? { usesRegistry } : {}),
  }
}

/** The line and column (1-based) of an offset in a source. */
export function lineColumn(code: string, offset: number) {
  const before = code.slice(0, offset)
  const line = before.split("\n").length
  return { line, column: offset - before.lastIndexOf("\n") }
}

const SOURCE_EXTENSIONS = ["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts"]

/**
 * Files scanned for queries & fragments: site src/, plugin src/, page components
 * and `.cache/fragments` (where source plugins write generated fragments, as in Gatsby).
 */
export async function findQueryFiles(
  siteDir: string,
  pluginDirs: string[],
  extraFiles: string[],
): Promise<string[]> {
  const pattern = `**/*.{${SOURCE_EXTENSIONS.join(",")}}`
  const ignore = [
    "**/node_modules/**",
    "**/*.d.ts",
    "**/__tests__/**",
    "**/*.test.*",
    "**/*.spec.*",
  ]
  const dirs = [
    path.join(siteDir, "src"),
    path.join(siteDir, ".cache", "fragments"),
    ...pluginDirs.map((d) => path.join(d, "src")),
  ]
  const files = new Set<string>()
  await Promise.all(
    dirs.map(async (dir) => {
      if (!fs.existsSync(dir)) return
      for (const f of await glob(pattern, { cwd: dir, absolute: true, ignore })) files.add(slash(f))
    }),
  )
  for (const f of extraFiles) files.add(slash(f.split("?")[0]!))
  return [...files]
}
