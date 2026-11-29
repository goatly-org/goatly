/**
 * For a server that hosts goatly: another framework's dev server and build (e.g. Astro, see
 * @goatly/astro) answer the site's URLs, and goatly serves and builds the pages the host has none
 * for. The host starts goatly with `develop({ embedded })` or `build({ hosted: true })`, in its
 * own process, and reads the data layer through these functions once that bootstrap ran.
 *
 * Experimental: may change between versions (`HOST_API_VERSION` increases when it does).
 */
import { waitUntilAllJobsComplete } from "./actions/jobs"
import { runGraphQL } from "./query/graphql-runner"
import { store } from "./redux"
import { routerIndex, runtimeDir } from "./vite/paths"
import { VIRTUAL } from "./vite/plugin"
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

/** Runs a query against the site's GraphQL schema, like the `graphql` helper of `createPages`. */
export async function runQuery<TData = Record<string, any>>(
  query: string,
  variables: Record<string, unknown> = {},
): Promise<HostQueryResult<TData>> {
  const result = await runGraphQL(query, variables, undefined)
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

/**
 * What the host puts where goatly's browser runtime looks for the page-data of a page
 * (`<prefix>/page-data/<path>/page-data.json`, `index` for `/`) when the page is the host's own:
 * the runtime then loads the document instead of rendering a page, without a failed request.
 */
export const HOST_PAGE_DATA = '{"hostPage":true}'

/** the module a compiled static query imports its result from: `STATIC_QUERY_MODULE_PREFIX` + hash */
export const STATIC_QUERY_MODULE_PREFIX = VIRTUAL.staticQueryPrefix

/**
 * Compiles the `graphql` tags and `graphql()` calls of a module, as goatly's Vite plugin does:
 * a static query becomes an import of `STATIC_QUERY_MODULE_PREFIX + hash`, whose default export is
 * `{ hash, data }` (see `runStaticQuery`); page queries and fragments become their hash. `null` when
 * the module has none.
 */
export function transformGraphQL(
  code: string,
  id: string,
): {
  code: string
  map: unknown
  /** the static queries the module imports the results of */
  staticQueries: Array<{ hash: string; text: string }>
} | null {
  const result = transformGraphQLTags(code, id, { virtualPrefix: STATIC_QUERY_MODULE_PREFIX })
  return result && { code: result.code, map: result.map, staticQueries: result.staticQueries }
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
  const result = await runGraphQL(query, {}, `sq--${hash}`)
  return {
    data: result.data,
    ...(result.errors?.length
      ? { errors: result.errors.map((e) => ({ message: e.message, locations: e.locations })) }
      : {}),
  }
}

/**
 * Resolves once the jobs that queries created are done (`createJobV2`, e.g. gatsby-plugin-sharp's
 * images, which it writes to public/static): before the host copies goatly's output.
 */
export function waitForJobs(): Promise<void> {
  return waitUntilAllJobsComplete()
}

export interface HostSite {
  directory: string
  /** goatly's output: the pages (build) and the files plugins write */
  publicDir: string
  cacheDir: string
  pathPrefix: string
  assetPrefix: string
  /** whether the paths are prefixed (`--prefix-paths`; never in develop) */
  prefixPaths: boolean
  trailingSlash: "always" | "never" | "ignore"
  /** the directories of the page creators (the site's and its themes' `src/pages`, configured ones) */
  pagesDirs: string[]
}

/** what the host needs to know about the site */
export function getSite(): HostSite {
  const { program, config, flattenedPlugins } = store.getState()
  return {
    directory: program.directory,
    publicDir: program.publicDir,
    cacheDir: program.cacheDir,
    pathPrefix: config.pathPrefix,
    assetPrefix: config.assetPrefix,
    prefixPaths: program.prefixPaths,
    trailingSlash: config.trailingSlash,
    pagesDirs: flattenedPlugins
      .filter((p) => p.name === "gatsby-plugin-page-creator")
      .map((p) => p.resolve),
  }
}

export interface HostPage {
  path: string
  /** a client-only route: the page answers every URL the pattern matches */
  matchPath?: string
  /** absolute path of the page component */
  component: string
}

/** the pages goatly serves (develop) or built (build) */
export function getPages(): HostPage[] {
  return [...store.getState().pages.values()].map((page) => ({
    path: page.path,
    ...(page.matchPath ? { matchPath: page.matchPath } : {}),
    component: page.componentPath,
  }))
}

/**
 * The modules of goatly's browser runtime that work outside of its app (no page loader, no
 * router): what `import … from "gatsby"` and `@reach/router` give a component, for a host that
 * renders components of the site itself (e.g. as islands of its own pages).
 */
export const runtime = {
  /** the directory of the runtime modules (`link.js`, `static-query.js`, `script.js`, …) */
  dir: runtimeDir,
  /** the `@reach/router` compatible module */
  router: routerIndex,
} as const
