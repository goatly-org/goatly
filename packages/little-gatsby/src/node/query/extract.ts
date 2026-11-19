import fs from "node:fs"
import path from "node:path"
import { parseSync } from "oxc-parser"
import { glob } from "tinyglobby"
import { murmurhash } from "../utils/murmurhash"
import { slash } from "../utils/paths"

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

/**
 * Extracts `graphql` tagged templates from a JS/TS module using oxc.
 * Classification follows Gatsby: tags passed to `useStaticQuery()` / `<StaticQuery query>`
 * are static queries, other tags containing an operation are page queries, and
 * fragment-only tags are fragments.
 */
export function extractFromSource(file: string, code: string): FileExtractionResult {
  if (!code.includes("graphql")) return { file, tags: [] }
  let program: any
  try {
    const result = parseSync(file, code, { lang: langFor(file) } as any)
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

  // which local name refers to gatsby's graphql tag?
  let graphqlImportedElsewhere = false
  const tagNames = new Set<string>()
  for (const stmt of program.body) {
    if (stmt.type !== "ImportDeclaration") continue
    for (const spec of stmt.specifiers ?? []) {
      const imported = spec.imported?.name ?? spec.imported?.value
      if (imported === "graphql") {
        if (GATSBY_MODULES.has(stmt.source.value)) tagNames.add(spec.local.name)
        else if (spec.local.name === "graphql") graphqlImportedElsewhere = true
      }
    }
  }
  if (!graphqlImportedElsewhere) tagNames.add("graphql")

  const staticTagStarts = new Set<number>()
  const variableInits = new Map<string, any>()
  const exportedTags = new Map<number, string>()

  walk(program, (node, parent) => {
    if (
      node.type === "VariableDeclarator" &&
      node.id?.type === "Identifier" &&
      node.init?.type === "TaggedTemplateExpression"
    ) {
      variableInits.set(node.id.name, node.init)
      if (parent?.type === "VariableDeclaration") {
        // export const query = graphql`...` – parent of the declaration is the export
      }
    }
    if (
      node.type === "ExportNamedDeclaration" &&
      node.declaration?.type === "VariableDeclaration"
    ) {
      for (const d of node.declaration.declarations) {
        if (d.init?.type === "TaggedTemplateExpression" && d.id?.type === "Identifier")
          exportedTags.set(d.init.start, d.id.name)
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
    if (arg?.type === "TaggedTemplateExpression") staticTagStarts.add(arg.start)
    else if (arg?.type === "Identifier") {
      const init = variableInits.get(arg.name)
      if (init) staticTagStarts.add(init.start)
    }
  }

  const tags: ExtractedTag[] = []
  let error: Error | undefined
  walk(program, (node) => {
    if (node.type !== "TaggedTemplateExpression") return
    const name = tagName(node.tag)
    if (!name || (node.tag.type === "Identifier" && !tagNames.has(name))) return
    const quasi = node.quasi
    if (quasi.expressions?.length) {
      error = new Error(
        `${file}: GraphQL tagged templates can't contain interpolations ("\${...}"). Use GraphQL fragments to share query parts.`,
      )
      return
    }
    const text: string = quasi.quasis.map((q: any) => q.value.cooked ?? q.value.raw).join("")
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

function langFor(file: string): string {
  const ext = path.extname(file)
  if (ext === ".ts" || ext === ".mts" || ext === ".cts") return "ts"
  if (ext === ".tsx") return "tsx"
  return "jsx"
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
