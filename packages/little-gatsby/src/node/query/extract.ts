import fs from "node:fs"
import path from "node:path"
import { parseSync } from "oxc-parser"
import { glob } from "tinyglobby"
import { murmurhash } from "../utils/murmurhash"
import { slash } from "../utils/paths"
import { sourceLang } from "../plugins/static-exports"

export type GraphQLTagKind = "page" | "static" | "fragment"

export interface ExtractedTag {
  kind: GraphQLTagKind
  text: string
  /** hash used for static queries (identical to Gatsby's) */
  hash: string
  start: number
  end: number
  /** for page queries: exported variable name */
  exportName?: string
  /** names of operations/fragments in the text */
  operationNames: string[]
  fragmentNames: string[]
}

export interface FileExtractionResult {
  file: string
  tags: ExtractedTag[]
  error?: Error
}

const GATSBY_MODULES = new Set(["gatsby", "little-gatsby"])

/** Gatsby-compatible static query hash */
export function hashQuery(text: string): string {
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

/**
 * Source ranges of the functions (and catch clauses) that declare one of `names` themselves – as a
 * parameter or a declaration in their body outside nested functions (block scoping is not
 * distinguished). A `graphql(...)` call inside such a range calls that binding, not the import.
 */
function shadowingRanges(program: any, names: Set<string>): Array<[number, number]> {
  const ranges: Array<[number, number]> = []
  const scopes: any[] = []
  const bindsInScope = (declared: string[]) => {
    const scope = scopes[scopes.length - 1]
    if (scope && declared.some((n) => names.has(n))) ranges.push([scope.start, scope.end])
  }
  const visit = (node: any) => {
    if (!node || typeof node !== "object") return
    if (Array.isArray(node)) {
      for (const child of node) visit(child)
      return
    }
    if (typeof node.type !== "string") return
    const isFunction = FUNCTION_TYPES.has(node.type)
    if (node.type === "FunctionDeclaration" || node.type === "ClassDeclaration")
      bindsInScope(node.id ? [node.id.name] : [])
    if (node.type === "VariableDeclarator") bindsInScope(patternNames(node.id))
    if (isFunction || node.type === "CatchClause") {
      scopes.push(node)
      const params = isFunction ? (node.params ?? []) : node.param ? [node.param] : []
      bindsInScope(params.flatMap((param: any) => patternNames(param)))
      // a function expression's own name is visible inside it
      if (node.type === "FunctionExpression" && node.id) bindsInScope([node.id.name])
    }
    for (const key in node) {
      if (key === "type" || key === "start" || key === "end" || key === "loc" || key === "range")
        continue
      const value = node[key]
      if (value && typeof value === "object") visit(value)
    }
    if (isFunction || node.type === "CatchClause") scopes.pop()
  }
  visit(program)
  return ranges
}

/**
 * Extracts the `graphql` documents of a JS/TS module using oxc: tagged templates (`graphql\`...\``,
 * Gatsby's form) and calls (`graphql(\`...\`, [fragments])`, gql.tada's form, which TypeScript can
 * type). Classification follows Gatsby: documents passed to `useStaticQuery()` /
 * `<StaticQuery query>` are static queries, other documents containing an operation are page
 * queries, and fragment-only documents are fragments.
 *
 * The call form is only recognized for a `graphql` imported from "gatsby" / "little-gatsby" (or
 * called on a namespace or default import of them), never for the global `graphql` Gatsby also
 * accepts for tags: a `graphql()` function of another library (e.g. gql.tada's own, for a client
 * of another GraphQL API) stays untouched.
 */
export function extractFromSource(file: string, code: string): FileExtractionResult {
  if (!code.includes("graphql")) return { file, tags: [] }
  let program: any
  try {
    const result = parseSync(file, code, { lang: sourceLang(file) } as any)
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
  for (const stmt of program.body) {
    if (stmt.type !== "ImportDeclaration" || stmt.importKind === "type") continue
    const fromGatsby = GATSBY_MODULES.has(stmt.source.value)
    for (const spec of stmt.specifiers ?? []) {
      if (spec.importKind === "type") continue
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
  const variableInits = new Map<string, any>()
  const exportedTags = new Map<number, string>()

  walk(program, (node) => {
    if (node.type === "VariableDeclarator" && node.id?.type === "Identifier") {
      const doc = documentNode(node.init)
      if (doc) variableInits.set(node.id.name, doc)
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
      if (name === "useStaticQuery" && node.arguments?.[0]) markStatic(node.arguments[0])
    }
    if (node.type === "JSXOpeningElement" && node.name?.name === "StaticQuery") {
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
      const init = variableInits.get(unwrapExpression(arg).name)
      if (init) staticTagStarts.add(init.start)
    }
  }

  const tags: ExtractedTag[] = []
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
      text = quasi.quasis.map((q: any) => q.value.cooked ?? q.value.raw).join("")
    } else if (isGraphqlCall(node)) {
      const arg = node.arguments?.[0]
      if (arg?.type === "Literal" && typeof arg.value === "string") text = arg.value
      else if (arg?.type === "TemplateLiteral" && !arg.expressions?.length)
        text = arg.quasis.map((q: any) => q.value.cooked ?? q.value.raw).join("")
      else {
        error = new Error(
          `${file}: the first argument of graphql() must be a string literal or a template literal without interpolations ("\${...}"), so that the query can be extracted at build time. Use GraphQL fragments to share query parts.`,
        )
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
      hash: hashQuery(text),
      start: node.start,
      end: node.end,
      exportName: exportedTags.get(node.start),
      operationNames,
      fragmentNames,
    })
  })
  return { file, tags, error }
}

export const SOURCE_EXTENSIONS = ["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts"]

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
