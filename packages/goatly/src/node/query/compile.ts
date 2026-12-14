import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import {
  Kind,
  getNamedType,
  isAbstractType,
  isObjectType,
  parse,
  print,
  validate,
  specifiedRules,
  NoUnusedFragmentsRule,
  type DefinitionNode,
  type DocumentNode,
  type FragmentDefinitionNode,
  type GraphQLError,
  type GraphQLNamedType,
  type GraphQLSchema,
  type Source,
  type ValidationContext,
  type ValidationRule,
} from "../gql"
import { store } from "../redux"
import { reporter } from "../reporter"
import { getSchema, schemaFingerprint } from "../schema"
import { apiRunnerNode } from "../api-runner"
import { slash } from "../utils/paths"
import { getStaticExports } from "../plugins/static-exports"
import {
  extractFromSource,
  findQueryFiles,
  lineColumn,
  type ExtractedTag,
  type FileExtractionResult,
} from "./extract"
import { readSitePageNodes } from "../site-page-nodes"
import { updateGraphQLEnv } from "./graphql-env"

/** files with an exported query that no page uses as its component, noted once per process */
const notedNonPageQueries = new Set<string>()
/** files warned about: a module the bundles include, with an exported query that is ignored */
const warnedIgnoredPageQueries = new Set<string>()

/** real paths of component paths (createPage keeps the path it gets, e.g. through a symlink) */
const realPaths = new Map<string, string>()
function realPath(file: string): string {
  let real = realPaths.get(file)
  if (real === undefined) {
    try {
      real = slash(fs.realpathSync(file))
    } catch {
      real = file
    }
    realPaths.set(file, real)
  }
  return real
}

/** whether `file` (a module id of Vite: a slashed real path) is the component of a page */
function isPageComponent(file: string): boolean {
  const components = [...store.getState().components.keys()].map((c) => c.split("?")[0]!)
  if (components.includes(file)) return true
  const real = realPath(file)
  return components.some((c) => realPath(c) === real)
}

/**
 * Warns (once per file) when a module the bundles include exports a page query but is not a page
 * component: the query never runs, yet the site renders the module (a page, a layout or
 * gatsby-browser imports it), e.g. a component that exports `query` instead of calling
 * `useStaticQuery`. Called by the Vite plugin for the modules it compiles. A template that no page
 * uses (e.g. for a content type the site's CMS has no entries of) is not bundled, so this is not
 * called for it; the query extraction notes it in verbose output only.
 */
export function warnIfPageQueryIsIgnored(file: string) {
  file = slash(file)
  if (warnedIgnoredPageQueries.has(file) || isPageComponent(file)) return
  warnedIgnoredPageQueries.add(file)
  reporter.warn(
    `Exported queries are only executed for page components – the query in "${file}" is ignored: the site imports this file, but no page uses it as its component. Use useStaticQuery (or a fragment in the page query) in other components.`,
  )
}

interface StaticQueryInfo {
  id: string
  hash: string
  name: string
  componentPath: string
  /** compiled text (with fragments) */
  query: string
  /** original text from the source file */
  rawText: string
}

export interface CompiledQueries {
  pageQueries: Map<string, { query: string; file: string }>
  staticQueries: Map<string, StaticQueryInfo>
  /** static query hashes used directly in each file */
  staticQueriesByFile: Map<string, string[]>
  /** all fragments by name (global, like in Gatsby), from tags and `graphql()` calls */
  fragments: Map<string, { def: FragmentDefinitionNode; file: string }>
  /**
   * the named queries by name (printed), for `QueryResult<"Name">`; `null` for a name used by
   * different queries
   */
  queries: Map<string, string | null>
  /**
   * whether the site uses the typed forms: `graphql()` calls (gql.tada's form) or the name-keyed
   * types (`QueryResult<"Name">`, …), not just tags
   */
  usesGraphqlTypes: boolean
  errors: number
  /** the errors counted in `errors`, for the development error overlay */
  problems: QueryProblem[]
}

/** An error in a site's queries: where it is (line and column 1-based), and its message. */
export interface QueryProblem {
  file: string
  message: string
  line?: number
  column?: number
  /** the file of the query that the error breaks, if it is another (the error is in a fragment) */
  queryFile?: string
}

const rules = specifiedRules.filter((r) => r !== NoUnusedFragmentsRule)

/**
 * A validation rule that finds the selections of SitePage nodes: fields of type SitePage (e.g.
 * `allSitePage { nodes }`, `sitePage`, a link to a page), fields of SitePage (e.g. in
 * `parent { ... on SitePage { path } }`), and root fields over an interface or union that includes
 * SitePage. (Other abstract fields, e.g. `parent`, read nodes by id: such reads are found when they
 * happen.)
 */
function sitePageSelections(
  schema: GraphQLSchema,
  onFound: () => void,
): ValidationRule | undefined {
  const sitePage = schema.getType("SitePage")
  if (!sitePage || !isObjectType(sitePage)) return undefined
  const queryType = schema.getQueryType()
  const includesSitePage = (type: GraphQLNamedType) =>
    type === sitePage || (isAbstractType(type) && schema.isSubType(type, sitePage))
  return (context: ValidationContext) => ({
    Field() {
      const type = context.getType()
      if (!type) return
      const named = getNamedType(type)
      const parent = context.getParentType()
      if (named === sitePage || parent === sitePage) onFound()
      else if (parent === queryType) {
        // (a connection: the type of its nodes)
        const nodes = isObjectType(named) ? named.getFields().nodes : undefined
        if (includesSitePage(nodes ? getNamedType(nodes.type) : named)) onFound()
      }
    },
  })
}

interface ParsedTag extends ExtractedTag {
  file: string
  /** the file's source (for the place of an error, see filePosition) */
  code: string
  document?: DocumentNode
}

/**
 * A position in a query's text (GraphQL's `locations`) as one in its file; without one, where the
 * text starts. Only for errors: it reads the file's source up to the tag.
 */
function filePosition(tag: ParsedTag, location: { line: number; column: number } | undefined) {
  // where the text starts: after the tag's backtick or the call's quote. (The text is the cooked
  // string: one with escapes, or of a file with CRLF line ends, is not in the code as is – then
  // after the first quote.)
  let at = tag.code.indexOf(tag.text, tag.start)
  if (at < 0 || at >= tag.end) {
    const quote = tag.code.slice(tag.start, tag.end).search(/[`'"]/)
    at = quote < 0 ? tag.start : tag.start + quote + 1
  }
  const start = lineColumn(tag.code, at)
  if (!location) return start
  return {
    line: start.line + location.line - 1,
    column: location.line === 1 ? start.column + location.column - 1 : location.column,
  }
}

function collectSpreads(node: any, out: Set<string>) {
  if (!node || typeof node !== "object") return
  if (Array.isArray(node)) {
    for (const n of node) collectSpreads(n, out)
    return
  }
  if (node.kind === Kind.FRAGMENT_SPREAD) out.add(node.name.value)
  for (const key of ["selectionSet", "selections", "definitions"])
    if (node[key]) collectSpreads(node[key], out)
}

const preprocessed = new Map<string, { digest: string; results: Promise<unknown[]> }>()

const digestOf = (contents: string) => crypto.createHash("sha1").update(contents).digest("hex")

/**
 * Runs `preprocessSource` for a file, once per contents in this process (like Gatsby, which only
 * parses changed files again): query extraction and the StaticImage transform both need it.
 */
export function runPreprocessSource(file: string, contents: string): Promise<unknown[]> {
  const key = slash(file)
  const digest = digestOf(contents)
  const last = preprocessed.get(key)
  if (last?.digest === digest) return last.results
  const results = apiRunnerNode("preprocessSource", { filename: file, contents })
  preprocessed.set(key, { digest, results })
  return results
}

/** the files preprocessSource ran for, with the digest of their contents */
export function preprocessedSources(): Array<[string, string]> {
  return [...preprocessed].map(([file, { digest }]) => [file, digest])
}

/**
 * Files another process ran preprocessSource for (the bundler's child gets the main process's):
 * not run again for the same contents – e.g. gatsby-plugin-image's would create its images'
 * jobs again. (Their results aren't known here: only for the StaticImage transform, which doesn't
 * read them.)
 */
export function markPreprocessed(sources: Array<[string, string]>) {
  for (const [file, digest] of sources)
    preprocessed.set(file, { digest, results: Promise.resolve([]) })
}

/**
 * What a file gave the query extraction, kept while the file is unchanged: develop compiles the
 * queries again on every refresh, and only changed files are read and parsed again.
 */
interface SourceEntry {
  /** the file's mtime, ctime and size when it was read */
  stamp: string
  extraction: Omit<FileExtractionResult, "tags">
  /** the file exports getServerData */
  getServerData: boolean
  /** the file's tags: parsed, or the GraphQL syntax error of their text */
  tags: Array<ParsedTag & { syntaxError?: GraphQLError }>
}

/** by slashed path, as given (a tag's `file` is compared with the page components' paths) */
const sources = new Map<string, SourceEntry>()

/**
 * Files to read again on the next compilation even if their stat is the same (develop's watcher
 * saw them change: a file system with coarse timestamps can keep the stat of a quick edit).
 */
export function forgetQueryFiles(files: Iterable<string>) {
  for (const file of files) sources.delete(slash(file))
}

/** a file's queries: from the cache while its stat is the same, else read and parsed */
async function sourceEntry(file: string): Promise<SourceEntry | undefined> {
  const key = slash(file)
  let stamp: string
  try {
    // (sync: thousands of files take a few milliseconds, fs.promises several times as long)
    const stat = fs.statSync(file)
    stamp = `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`
  } catch {
    sources.delete(key)
    return undefined
  }
  const cached = sources.get(key)
  if (cached?.stamp === stamp) return cached
  const code = await readSource(file)
  if (code === undefined) {
    sources.delete(key)
    return undefined
  }
  const { tags: extracted, ...extraction } = extractFromSource(file, code)
  const tags: SourceEntry["tags"] = []
  for (const tag of extraction.error ? [] : extracted) {
    const entry: SourceEntry["tags"][number] = { ...tag, file, code }
    try {
      entry.document = parse(tag.text)
    } catch (e) {
      entry.syntaxError = e as GraphQLError
    }
    tags.push(entry)
  }
  const getServerData =
    code.includes("getServerData") && getStaticExports(file, code).includes("getServerData")
  const entry = { stamp, extraction, tags, getServerData }
  sources.set(key, entry)
  return entry
}

/**
 * The validation of a tag's document (with the fragments it uses), kept while the tag, its
 * fragments and the schema's types are the same: the tags and fragments of unchanged files are the
 * same objects (see `sources`).
 */
const validations = new WeakMap<
  ParsedTag,
  {
    schema: string
    extraDefs: DefinitionNode[]
    errors: readonly GraphQLError[]
    selectsSitePages: boolean
  }
>()

const prints = new WeakMap<DefinitionNode, string>()
/** a definition of a cached tag (see `sources`), printed once (a refresh printed them in 20 ms) */
function printDefinition(def: DefinitionNode): string {
  let printed = prints.get(def)
  if (printed === undefined) {
    printed = print(def)
    prints.set(def, printed)
  }
  return printed
}

async function readSource(file: string): Promise<string | undefined> {
  try {
    let code = await fs.promises.readFile(file, "utf8")
    if (store.getState().flattenedPlugins.some((p) => p.nodeAPIs.includes("preprocessSource"))) {
      const results = await runPreprocessSource(file, code)
      const processed = results.find((r) => typeof r === "string") as string | undefined
      if (processed) code = processed
    }
    return code
  } catch {
    return undefined
  }
}

/**
 * Extracts and compiles all queries of the site:
 * page queries of page components, static queries and fragments.
 */
export async function extractAndCompileQueries(): Promise<CompiledQueries> {
  const state = store.getState()
  const siteDir = state.program.directory
  const pluginDirs = state.flattenedPlugins
    .map((p) => p.resolve)
    .filter((d) => path.isAbsolute(d) && d !== siteDir && fs.existsSync(d))
  const componentPaths = [...state.components.keys()].map((c) => c.split("?")[0]!)
  await apiRunnerNode("onPreExtractQueries", {})
  const files = await findQueryFiles(siteDir, pluginDirs, componentPaths)
  const result = await compileFiles(files, componentPaths)
  await updateGraphQLEnv(result)
  return result
}

export async function compileFiles(
  files: string[],
  componentPaths: string[],
): Promise<CompiledQueries> {
  const fragments = new Map<string, { def: FragmentDefinitionNode; file: string }>()
  const result: CompiledQueries = {
    pageQueries: new Map(),
    staticQueries: new Map(),
    staticQueriesByFile: new Map(),
    fragments,
    queries: new Map(),
    usesGraphqlTypes: false,
    errors: 0,
    problems: [],
  }
  const fail = (meta: object, problem: QueryProblem) => {
    reporter.panicOnBuild(meta)
    result.errors++
    result.problems.push(problem)
  }
  const parsed: ParsedTag[] = []
  /** the tag of a parsed text (GraphQL's `Source`): where an error of validation is */
  const tagOfSource = new Map<Source, ParsedTag>()
  const components = new Set(componentPaths.map(slash))

  const entries = await Promise.all(
    files.map(async (file) => ({ file, entry: await sourceEntry(file) })),
  )
  // (files gone from the site)
  const listed = new Set(files.map(slash))
  for (const key of sources.keys()) if (!listed.has(key)) sources.delete(key)
  for (const { file, entry: source } of entries) {
    if (!source) continue
    const { extraction } = source
    if (source.getServerData && components.has(slash(file))) {
      const sourceMessage = `"${file}" exports getServerData, but goatly only builds static pages: server-side rendering (SSR) is not supported, and the page would render without its serverData.\n\nTo migrate, remove the getServerData export and either:\n  - source the data at build time (sourceNodes) and read it with the page query, or\n  - fetch it in the browser, e.g. in a useEffect.`
      fail({ context: { sourceMessage } }, { file, message: sourceMessage })
    }
    if (extraction.error) {
      if (components.has(slash(file))) {
        fail(
          {
            context: { sourceMessage: `Could not extract queries from "${file}"` },
            error: extraction.error,
          },
          { file, message: `Could not extract queries: ${extraction.error.message}` },
        )
      } else reporter.verbose(`Skipping query extraction for ${file}: ${extraction.error.message}`)
      continue
    }
    // gatsby's graphql() with a query that can't be extracted: an error in any file (unlike
    // Gatsby's tags, whose extraction errors only count in page components)
    for (const { message, line, column } of extraction.callErrors ?? [])
      fail({ id: "85911", context: { sourceMessage: message } }, { file, message, line, column })
    if (extraction.usesRegistry) result.usesGraphqlTypes = true
    for (const entry of source.tags) {
      if (entry.call) result.usesGraphqlTypes = true
      const e = entry.syntaxError
      if (e || !entry.document) {
        fail(
          {
            id: "85911",
            context: {
              sourceMessage: `GraphQL syntax error in "${file}": ${e?.message}`,
            },
          },
          {
            file,
            message: `GraphQL syntax error: ${e?.message}`,
            ...filePosition(entry, e?.locations?.[0]),
          },
        )
        continue
      }
      if (entry.document.loc) tagOfSource.set(entry.document.loc.source, entry)
      for (const def of entry.document.definitions) {
        if (def.kind === Kind.OPERATION_DEFINITION && def.operation === "query" && def.name) {
          const printed = printDefinition(def)
          const existing = result.queries.get(def.name.value)
          result.queries.set(
            def.name.value,
            existing === undefined || existing === printed ? printed : null,
          )
        }
        if (def.kind === Kind.FRAGMENT_DEFINITION) {
          const existing = fragments.get(def.name.value)
          if (existing && printDefinition(existing.def) !== printDefinition(def)) {
            const sourceMessage = `There are multiple fragments with the name "${def.name.value}".\n  - ${existing.file}\n  - ${file}`
            fail(
              { id: "85908", context: { sourceMessage } },
              { file, message: sourceMessage, ...filePosition(entry, def.loc?.startToken) },
            )
          }
          fragments.set(def.name.value, { def, file })
        }
      }
      parsed.push(entry)
    }
  }

  const schema = getSchema()
  const schemaKey = schemaFingerprint(schema)
  const compile = (tag: ParsedTag): string | undefined => {
    const doc = tag.document!
    const ops = doc.definitions.filter((d) => d.kind === Kind.OPERATION_DEFINITION)
    const needed = new Set<string>()
    const ownFragments = new Set(
      doc.definitions
        .filter((d) => d.kind === Kind.FRAGMENT_DEFINITION)
        .map((d: any) => d.name.value),
    )
    collectSpreads(ops, needed)
    for (const n of ownFragments)
      collectSpreads(
        doc.definitions.find((d: any) => d.name?.value === n),
        needed,
      )
    // transitive closure
    const queue = [...needed]
    while (queue.length) {
      const name = queue.pop()!
      const frag = fragments.get(name)
      if (!frag) continue
      const nested = new Set<string>()
      collectSpreads(frag.def, nested)
      for (const n of nested)
        if (!needed.has(n)) {
          needed.add(n)
          queue.push(n)
        }
    }
    const extraDefs: DefinitionNode[] = []
    for (const name of needed) {
      if (ownFragments.has(name)) continue
      const frag = fragments.get(name)
      if (frag) extraDefs.push(frag.def)
    }
    const fullDoc: DocumentNode = {
      kind: Kind.DOCUMENT,
      definitions: [...doc.definitions, ...extraDefs],
    }
    let validation = validations.get(tag)
    if (
      !validation ||
      validation.schema !== schemaKey ||
      validation.extraDefs.length !== extraDefs.length ||
      validation.extraDefs.some((d, i) => d !== extraDefs[i])
    ) {
      let selectsSitePages = false
      const findSitePages = sitePageSelections(schema, () => (selectsSitePages = true))
      const errors = validate(schema, fullDoc, findSitePages ? [...rules, findSitePages] : rules)
      validation = { schema: schemaKey, extraDefs, errors, selectsSitePages }
      validations.set(tag, validation)
    }
    const { errors, selectsSitePages } = validation
    if (errors.length) {
      const sourceMessage = `There was an error in your GraphQL query:\n\n${errors.map((e) => e.message).join("\n")}\n\nFile: ${tag.file}`
      reporter.panicOnBuild({ id: "85923", context: { sourceMessage } })
      result.errors++
      for (const e of errors) {
        // (an error in a fragment of another tag: its position is in that tag's text)
        const at = (e.source && tagOfSource.get(e.source)) ?? tag
        result.problems.push({
          file: at.file,
          message: e.message,
          ...filePosition(at, e.locations?.[0]),
          ...(at.file === tag.file ? {} : { queryFile: tag.file }),
        })
      }
      return undefined
    }
    // (the nodes exist before the query runs, also in query workers)
    if (selectsSitePages) readSitePageNodes(`the ${tag.kind} query of ${tag.file}`)
    return extraDefs.length
      ? `${tag.text}\n${extraDefs.map((d) => printDefinition(d)).join("\n")}`
      : tag.text
  }

  for (const tag of parsed) {
    if (tag.kind === "fragment") continue
    if (tag.kind === "page") {
      const file = slash(tag.file)
      if (!components.has(file)) {
        // Not a warning: a template that no page uses (yet) is expected, e.g. when the site's CMS
        // has no entries of its content type. Modules the bundles include are warned about by
        // warnIfPageQueryIsIgnored, as the site renders them without their query.
        if (tag.exportName && !notedNonPageQueries.has(file)) {
          notedNonPageQueries.add(file)
          reporter.verbose(
            `No page uses "${file}" as its component: its exported query is not run.`,
          )
        }
        continue
      }
      if (result.pageQueries.has(file)) {
        reporter.warn(`Multiple page queries found in "${file}". Only the first one is used.`)
        continue
      }
      const query = compile(tag)
      if (query) result.pageQueries.set(file, { query, file })
    } else {
      const query = compile(tag)
      if (!query) continue
      const name = tag.operationNames[0] ?? `sq${tag.hash}`
      result.staticQueries.set(tag.hash, {
        id: `sq--${slash(path.relative(store.getState().program.directory, tag.file)).replace(/[^a-zA-Z0-9-_]/g, "-")}`,
        hash: tag.hash,
        name,
        componentPath: slash(tag.file),
        query,
        rawText: tag.text,
      })
      const list = result.staticQueriesByFile.get(slash(tag.file)) ?? []
      list.push(tag.hash)
      result.staticQueriesByFile.set(slash(tag.file), list)
    }
  }

  // update the store like Gatsby's query-watcher does. Like in Gatsby's develop, a page component
  // whose query has an error keeps its last good query: its pages show their last data (under
  // the error overlay) instead of none until the query is fixed. (A build fails on the error.)
  const state = store.getState()
  const failedFiles = new Set(result.problems.map((p) => slash(p.queryFile ?? p.file)))
  for (const [componentPath, component] of state.components) {
    const base = componentPath.split("?")[0]!
    const query =
      result.pageQueries.get(base)?.query ?? (failedFiles.has(base) ? component.query : "") ?? ""
    store.dispatch({ type: "QUERY_EXTRACTED", payload: { componentPath, query } })
  }
  for (const id of state.staticQueryComponents.keys())
    store.dispatch({ type: "REMOVE_STATIC_QUERY", payload: id })
  for (const sq of result.staticQueries.values()) {
    store.dispatch({
      type: "REPLACE_STATIC_QUERY",
      payload: {
        id: sq.hash,
        name: sq.name,
        componentPath: sq.componentPath,
        query: sq.query,
        hash: sq.hash,
      },
    })
  }
  return result
}
