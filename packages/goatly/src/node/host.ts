/**
 * For a server that hosts goatly: another framework's dev server and build (e.g. Astro, see
 * @goatly/astro) answer the site's URLs, and goatly serves and builds the pages the host has none
 * for. The host starts goatly with `develop({ embedded })` or `build({ hosted: true })`, in its
 * own process, and reads the data layer through these functions once that bootstrap ran.
 *
 * What goatly knows stays here: where its pages are written, how a host's page is marked for the
 * browser runtime, how a source file of the site is compiled. The host asks instead of copying it.
 *
 * Experimental: may change between versions (`HOST_API_VERSION` increases when it does).
 */
import fs from "node:fs"
import path from "node:path"
import { waitUntilAllJobsComplete } from "./actions/jobs"
import { loadEnvFiles } from "./bootstrap"
import { HOST_PAGE_DATA } from "./build/page-data"
import { runGraphQL, type QueryResult } from "./query/graphql-runner"
import { store } from "./redux"
import type { FlattenedPlugin } from "./types"
import { generateHtmlPath, generatePageDataPath, slash } from "./utils/paths"
import { runtimeDefines, type RuntimeValues } from "./vite/config"
import { runtimeDir } from "./vite/paths"
import { compileJsxInJs, mayHaveJsxInJs } from "./vite/plugin"
import { isSourceFile, nodeModulesPluginDirs } from "./vite/source-files"
import { transformGraphQLTags } from "./vite/transforms"

/** increases when a function here changes incompatibly */
export const HOST_API_VERSION = 1

export interface HostQueryError {
  message: string
  locations?: ReadonlyArray<{ line: number; column: number }>
  path?: ReadonlyArray<string | number>
}

export interface HostQueryResult<TData = Record<string, any>> {
  data?: TData | null
  errors?: HostQueryError[]
}

/** a query's result as plain data: the errors without their classes and stacks */
function toHostResult<TData>(result: QueryResult): HostQueryResult<TData> {
  return {
    data: result.data as TData | null | undefined,
    ...(result.errors?.length
      ? {
          errors: result.errors.map((e) => ({
            message: e.message,
            locations: e.locations,
            path: e.path,
          })),
        }
      : {}),
  }
}

/** Runs a query against the site's GraphQL schema, like the `graphql` helper of `createPages`. */
export async function runQuery<TData = Record<string, any>>(
  query: string,
  variables: Record<string, unknown> = {},
): Promise<HostQueryResult<TData>> {
  return toHostResult(await runGraphQL(query, variables, undefined))
}

/**
 * The result of a static query. goatly extracted the queries of the site's and its plugins' `src/`
 * (with the fragments they spread, wherever those are defined): they are found by `hash`. For a
 * query of another file, pass its `text`: it runs as written, so it can only spread fragments it
 * defines itself.
 */
export async function runStaticQuery(hash: string, text?: string): Promise<HostQueryResult> {
  const extracted = store.getState().staticQueryComponents.get(hash)
  const query = extracted?.query ?? text
  if (query === undefined)
    return { errors: [{ message: `Unknown static query "${hash}": goatly did not extract it` }] }
  return toHostResult(await runGraphQL(query, {}, `sq--${hash}`))
}

/** the directories of the site's npm plugins (see `isSourceFile`), for the loaded plugins */
let sourceDirs: { plugins: FlattenedPlugin[]; dirs: string[] } | undefined

/**
 * Compiles a source file of the site as goatly's own Vite plugin does, for a host that bundles
 * components of the site itself: `graphql` tags and `graphql()` calls (a static query becomes an
 * import of `modulePrefix + hash`, a module the host provides with `{ hash, data }` as its default
 * export, see `runStaticQuery`; page queries and fragments become their hash), and JSX in `.js`
 * files with the site's `jsxRuntime` and `jsxImportSource`. `null` for a file that is not a source
 * of the site (dependencies in node_modules, but not themes and plugins) or that needs neither.
 */
export async function transformSource(
  code: string,
  id: string,
  options: {
    /** the module a compiled static query imports its result from: this prefix + its hash */
    modulePrefix: string
    /** the dev server (the development JSX runtime) */
    dev: boolean
    /** browser code: with React Fast Refresh in the dev server */
    client: boolean
  },
): Promise<{
  code: string
  map?: any
  /** the static queries the module imports the results of */
  staticQueries: Array<{ hash: string; text: string }>
} | null> {
  const file = slash(id.split("?")[0]!)
  const { flattenedPlugins, config } = store.getState()
  if (sourceDirs?.plugins !== flattenedPlugins)
    sourceDirs = { plugins: flattenedPlugins, dirs: nodeModulesPluginDirs() }
  // (goatly's own runtime modules are compiled already, also when linked into a workspace)
  if (file.startsWith(`${slash(runtimeDir)}/`) || !isSourceFile(file, sourceDirs.dirs)) return null
  let result: { code: string; map?: any } | null = null
  let staticQueries: Array<{ hash: string; text: string }> = []
  if (code.includes("graphql")) {
    const compiled = transformGraphQLTags(code, id, { virtualPrefix: options.modulePrefix })
    if (compiled) {
      ;({ staticQueries } = compiled)
      code = compiled.code
      result = { code, map: compiled.map }
    }
  }
  if (mayHaveJsxInJs(file, code))
    result = await compileJsxInJs(code, file, {
      jsxRuntime: config.jsxRuntime,
      jsxImportSource: config.jsxImportSource,
      dev: options.dev,
      refresh: options.dev && options.client,
      sourcemap: true,
    })
  return result && { ...result, staticQueries }
}

/**
 * Loads the site's `.env.<mode>` file into `process.env`, as goatly does when it starts: for a host
 * that needs the site's variables before that ({@link defines}).
 */
export function loadEnv(directory: string, command: "build" | "develop"): Promise<void> {
  return loadEnvFiles(directory, command)
}

/**
 * The globals goatly's runtime modules and the site's code read (`__PATH_PREFIX__`,
 * `process.env.GATSBY_*`, …), as Vite `define` entries, for a host's own bundles of them.
 */
export function defines(values: RuntimeValues): Record<string, string> {
  return runtimeDefines(values)
}

/**
 * Resolves once the jobs that queries created are done (`createJobV2`, e.g. gatsby-plugin-sharp's
 * images, which it writes to public/static): before the host copies goatly's output.
 */
export function waitForJobs(): Promise<void> {
  return waitUntilAllJobsComplete()
}

export interface HostSite {
  /** goatly's output: the pages (build) and the files plugins write */
  publicDir: string
  pathPrefix: string
  /** whether the paths are prefixed (`--prefix-paths`; never in develop) */
  prefixPaths: boolean
}

/** what the host needs to know about the site */
export function getSite(): HostSite {
  const { program, config } = store.getState()
  return {
    publicDir: program.publicDir,
    pathPrefix: config.pathPrefix,
    prefixPaths: program.prefixPaths,
  }
}

export interface HostPage {
  path: string
  /** its HTML file in goatly's output, relative to it (`about/index.html`) */
  htmlFile: string
  /** its page-data file in goatly's output, relative to it (`page-data/about/page-data.json`) */
  pageDataFile: string
}

/** the pages goatly built, with the files it wrote for them */
export function getPages(): HostPage[] {
  return [...store.getState().pages.keys()].map((pagePath) => ({
    path: pagePath,
    htmlFile: slash(generateHtmlPath("", pagePath)),
    pageDataFile: slash(generatePageDataPath("", pagePath)),
  }))
}

/**
 * Marks pages of the host's in an output directory, for goatly's browser runtime: where the
 * page-data of a page would be, a marker says that the page is the host's, so a `<Link>` to it (and
 * its prefetching) loads the document without a failed request. A page that has page-data there is
 * left as it is. Returns the number of markers written.
 */
export function writeHostPageMarkers(dir: string, pagePaths: Iterable<string>): number {
  let written = 0
  const made = new Set<string>()
  for (const pagePath of pagePaths) {
    const file = generatePageDataPath(dir, pagePath)
    const parent = path.dirname(file)
    if (!made.has(parent)) {
      fs.mkdirSync(parent, { recursive: true })
      made.add(parent)
    }
    try {
      fs.writeFileSync(file, HOST_PAGE_DATA, { flag: "wx" })
      written++
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e
    }
  }
  return written
}
