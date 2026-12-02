import fs from "node:fs"
import path from "node:path"
import type { DefinitionSummary } from "@goatly/wasm"
import { store } from "../redux"
import { reporter } from "../reporter"
import { getSchema } from "../schema"
import { apiRunnerNode } from "../api-runner"
import { slash } from "../utils/paths"
import { getStaticExports } from "../plugins/static-exports"
import { extractFromSource, findQueryFiles, type ExtractedTag } from "./extract"
import { readSitePageNodes } from "../site-page-nodes"
import { prepareDocument, summarizeDocument } from "../engine"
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

export interface StaticQueryInfo {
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
  /**
   * all fragments by name (global, like in Gatsby), from tags and `graphql()` calls: printed, and
   * the fragments they spread
   */
  fragments: Map<string, { printed: string; spreads: string[]; file: string }>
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
}

interface ParsedTag extends ExtractedTag {
  file: string
  /** the document's definitions (the engine's summary) */
  definitions?: DefinitionSummary[]
}

const preprocessed = new Map<string, { contents: string; results: Promise<unknown[]> }>()

/**
 * Runs `preprocessSource` for a file, once per contents in this process (like Gatsby, which only
 * parses changed files again): query extraction and the StaticImage transform both need it.
 */
export function runPreprocessSource(file: string, contents: string): Promise<unknown[]> {
  const key = slash(file)
  const last = preprocessed.get(key)
  if (last?.contents === contents) return last.results
  const results = apiRunnerNode("preprocessSource", { filename: file, contents })
  preprocessed.set(key, { contents, results })
  return results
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
  const fragments = new Map<string, { printed: string; spreads: string[]; file: string }>()
  const result: CompiledQueries = {
    pageQueries: new Map(),
    staticQueries: new Map(),
    staticQueriesByFile: new Map(),
    fragments,
    queries: new Map(),
    usesGraphqlTypes: false,
    errors: 0,
  }
  const parsed: ParsedTag[] = []
  const components = new Set(componentPaths.map(slash))

  const sources = await Promise.all(
    files.map(async (file) => ({ file, code: await readSource(file) })),
  )
  for (const { file, code } of sources) {
    if (code === undefined) continue
    if (
      components.has(slash(file)) &&
      code.includes("getServerData") &&
      getStaticExports(file, code).includes("getServerData")
    ) {
      reporter.panicOnBuild({
        context: {
          sourceMessage: `"${file}" exports getServerData, but goatly only builds static pages: server-side rendering (SSR) is not supported, and the page would render without its serverData.\n\nTo migrate, remove the getServerData export and either:\n  - source the data at build time (sourceNodes) and read it with the page query, or\n  - fetch it in the browser, e.g. in a useEffect.`,
        },
      })
      result.errors++
    }
    const extraction = extractFromSource(file, code)
    if (extraction.error) {
      if (components.has(slash(file))) {
        reporter.panicOnBuild({
          context: { sourceMessage: `Could not extract queries from "${file}"` },
          error: extraction.error,
        })
        result.errors++
      } else reporter.verbose(`Skipping query extraction for ${file}: ${extraction.error.message}`)
      continue
    }
    // gatsby's graphql() with a query that can't be extracted: an error in any file (unlike
    // Gatsby's tags, whose extraction errors only count in page components)
    for (const message of extraction.callErrors ?? []) {
      reporter.panicOnBuild({ id: "85911", context: { sourceMessage: message } })
      result.errors++
    }
    if (extraction.usesRegistry) result.usesGraphqlTypes = true
    for (const tag of extraction.tags) {
      if (tag.call) result.usesGraphqlTypes = true
      const entry: ParsedTag = { ...tag, file }
      const summary = summarizeDocument(tag.text)
      if (!Array.isArray(summary)) {
        reporter.panicOnBuild({
          id: "85911",
          context: {
            sourceMessage: `GraphQL syntax error in "${file}": ${summary.message}`,
          },
        })
        result.errors++
        continue
      }
      entry.definitions = summary
      for (const def of summary) {
        if (def.kind === "operation" && def.operation === "query" && def.name) {
          const existing = result.queries.get(def.name)
          result.queries.set(
            def.name,
            existing === undefined || existing === def.printed ? def.printed : null,
          )
        }
        if (def.kind === "fragment") {
          const name = def.name!
          const existing = fragments.get(name)
          if (existing && existing.printed !== def.printed) {
            reporter.panicOnBuild({
              id: "85908",
              context: {
                sourceMessage: `There are multiple fragments with the name "${name}".\n  - ${existing.file}\n  - ${file}`,
              },
            })
            result.errors++
          }
          fragments.set(name, { printed: def.printed, spreads: def.spreads, file })
        }
      }
      parsed.push(entry)
    }
  }

  const schema = getSchema()
  const compile = (tag: ParsedTag): string | undefined => {
    const defs = tag.definitions!
    const needed = new Set<string>()
    const ownFragments = new Set(defs.filter((d) => d.kind === "fragment").map((d) => d.name!))
    for (const d of defs) if (d.kind === "operation" || d.kind === "fragment") for (const n of d.spreads) needed.add(n)
    // transitive closure
    const queue = [...needed]
    while (queue.length) {
      const name = queue.pop()!
      const frag = fragments.get(name)
      if (!frag) continue
      for (const n of frag.spreads)
        if (!needed.has(n)) {
          needed.add(n)
          queue.push(n)
        }
    }
    const extraDefs: string[] = []
    for (const name of needed) {
      if (ownFragments.has(name)) continue
      const frag = fragments.get(name)
      if (frag) extraDefs.push(frag.printed)
    }
    const query = extraDefs.length ? `${tag.text}\n${extraDefs.join("\n")}` : tag.text
    // (graphql-js' rules without NoUnusedFragments; and whether it selects SitePage nodes)
    const prepared = prepareDocument(schema, query, { validate: true, sitePages: true })
    if (prepared.kind !== "valid") {
      const messages =
        prepared.kind === "invalid"
          ? prepared.errors.map((e) => e.message)
          : [prepared.message]
      reporter.panicOnBuild({
        id: "85923",
        context: {
          sourceMessage: `There was an error in your GraphQL query:\n\n${messages.join("\n")}\n\nFile: ${tag.file}`,
        },
      })
      result.errors++
      return undefined
    }
    // (the nodes exist before the query runs, also in query workers)
    if (prepared.sitePages) readSitePageNodes(`the ${tag.kind} query of ${tag.file}`)
    return query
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

  // update the store like Gatsby's query-watcher does
  const state = store.getState()
  for (const [componentPath] of state.components) {
    const base = componentPath.split("?")[0]!
    store.dispatch({
      type: "QUERY_EXTRACTED",
      payload: { componentPath, query: result.pageQueries.get(base)?.query ?? "" },
    })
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
