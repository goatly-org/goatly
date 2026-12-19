import type { DataStore } from "./datastore/types"
import type { ReporterTransport } from "./reporter-transports"
import type { RendererDescriptor } from "./renderer"

interface NodeInternal {
  type: string
  contentDigest: string
  owner?: string
  mediaType?: string
  content?: string
  description?: string
  contentFilePath?: string
  fieldOwners?: Record<string, string>
  ignoreType?: boolean
  counter?: number
  [key: string]: unknown
}

export interface Node {
  id: string
  parent: string | null
  children: string[]
  internal: NodeInternal
  fields?: Record<string, unknown>
  [key: string]: unknown
}

interface PluginRefObject {
  resolve: string
  options?: Record<string, unknown>
  /** directory the plugin is resolved from (default: the site) */
  parentDir?: string
  __key?: string
}
export type PluginRef = string | PluginRefObject

export interface FlattenedPlugin {
  id: string
  /** the plugin's name, which its nodes, cache and API runs go by */
  name: string
  /**
   * the name of its package, as the site installs and imports it: not `name` for a package that
   * runs as a Gatsby plugin (`goatly.runsAs`, see plugins/resolve-plugin.ts). Not set for goatly's
   * internal plugins.
   */
  packageName?: string
  version: string
  /** Absolute directory of the plugin */
  resolve: string
  pluginOptions: { plugins: any[]; [key: string]: unknown }
  nodeAPIs: string[]
  browserAPIs: string[]
  ssrAPIs: string[]
  /** absolute paths of the plugin's API files */
  pluginFilepath: string
  gatsbyNodePath?: string
  gatsbyBrowserPath?: string
  gatsbySSRPath?: string
  gatsbyWorkerPath?: string
  subPluginPaths?: string[]
  /** loaded gatsby-node module (not serialized) */
  module?: Record<string, any>
  isSubPlugin?: boolean
  /** a Gatsby theme: the plugin has its own gatsby-config */
  isTheme?: boolean
}

export interface Page {
  path: string
  matchPath?: string
  component: string
  componentPath: string
  componentChunkName: string
  internalComponentName: string
  context: Record<string, unknown>
  updatedAt: number
  pluginCreator___NODE: string
  pluginCreatorId: string
  ownerNodeId?: string
  defer?: boolean
  mode: "SSG" | "DSG" | "SSR"
  isCreatedByStatefulCreatePages: boolean
}

export interface ComponentState {
  componentPath: string
  componentChunkName: string
  query: string
  pages: Set<string>
  isInBootstrap: boolean
  Head?: boolean
}

export interface StaticQueryState {
  id: string
  name: string
  componentPath: string
  query: string
  hash: string
}

export interface Redirect {
  fromPath: string
  toPath: string
  isPermanent?: boolean
  redirectInBrowser?: boolean
  force?: boolean
  statusCode?: number
  ignoreCase?: boolean
  [key: string]: unknown
}

export interface Job {
  id: string
  name: string
  inputPaths: Array<{ path: string; contentDigest: string }>
  outputDir: string
  args: Record<string, unknown>
  plugin: { name: string; version: string; resolve: string }
  contentDigest: string
}

export interface ProgramState {
  directory: string
  command: "build" | "develop" | "serve"
  sitePackageJson: Record<string, any>
  prefixPaths: boolean
  host: string
  port: number
  https?: boolean
  open?: boolean
  verbose?: boolean
  extensions: string[]
  browserslist: string[]
  report?: unknown
  /** our own extras */
  publicDir: string
  cacheDir: string
  /**
   * goatly runs inside another server that owns the URLs goatly has no page for (see
   * `node/host.ts`): the browser loads their documents instead of showing the 404 page
   */
  hosted?: boolean
}

interface GoatlyExtras {
  /** Reporter transports all output goes to (default: the console), see `goatly/reporter` */
  reporter?: ReporterTransport | ReporterTransport[]
  /** Custom datastore implementation (default: the logfile store, see `logFileDataStore`) */
  datastore?: DataStore | ((ctx: { cacheDir: string }) => DataStore | Promise<DataStore>)
  /** Additional Vite configuration merged into the generated config */
  vite?: Record<string, any> | ((env: { command: "build" | "serve"; stage: string }) => any)
  /** Number of worker threads for query running / HTML rendering. Defaults to available parallelism - 1 */
  renderWorkers?: number
  /** Run page queries in worker threads (default: true for 500+ queries, or fewer slow ones) */
  parallelQueryRunning?: boolean
  /** Inline page data in the HTML instead of fetching page-data.json on first load */
  inlinePageData?: boolean
  /** Inline the CSS of a page into <style> tags (Gatsby default) instead of <link> tags */
  inlineCss?: boolean
  /** Add `<meta name="generator" content="goatly ...">` to the `<head>` of pages (default: true) */
  generatorMeta?: boolean
  /** Server-render pages in `develop` (default: true) */
  devSSR?: boolean
  /** What renders the pages instead of react-dom: `{ name, module, options? }`, see node/renderer.ts */
  renderer?: RendererDescriptor
  /** Enable Gatsby module aliasing for Node plugins (`require("gatsby/graphql")` etc). Default true */
  gatsbyModuleAlias?: boolean
  /**
   * Generates the declaration file that types `graphql()` documents and `QueryResult<"Name">` with
   * gql.tada (default: for sites with a tsconfig.json that use them, at
   * `src/gatsby-graphql-env.d.ts`). `true` generates it in any case, `false` never.
   */
  gqlTada?: boolean | { typesOutputPath?: string }
  /** 404 pages of site sections (path prefixes), e.g. one per language; see README "Multiple 404 pages" */
  notFoundPages?: NotFoundPagesOption
  /**
   * React Compiler, run with Oxc's port (`oxc-transform-react`) instead of Babel. Unset: on when
   * the site's Babel config uses `babel-plugin-react-compiler`. See README "React Compiler".
   */
  reactCompiler?: boolean | ReactCompilerConfig
}

/** Options of the `reactCompiler` option (those of babel-plugin-react-compiler that Oxc's port has). */
export interface ReactCompilerConfig {
  compilationMode?: "infer" | "syntax" | "annotation" | "all"
  panicThreshold?: "none" | "critical_errors" | "all_errors"
  /** default: the installed React (17, 18 or 19); 19 with another renderer */
  target?: "17" | "18" | "19"
  gating?: { source: string; importSpecifierName: string }
  dynamicGating?: { source: string }
  /** "client" (default), "ssr" (SSR output in server bundles), "lint" (diagnostics only) */
  outputMode?: "client" | "ssr" | "lint"
  /** print React Compiler's diagnostics (default: only in lint mode) */
  reportDiagnostics?: boolean
  eslintSuppressionRules?: string[]
  flowSuppressions?: boolean
  ignoreUseNoForget?: boolean
  customOptOutDirectives?: string[]
  /** files to compile: substrings of their path, or a function (default: all but node_modules) */
  sources?: string[] | ((filename: string) => boolean)
  environment?: Record<string, unknown>
}

type NotFoundPagesOption = ReadonlyArray<string> | Readonly<Record<string, string>>

/** a site section with its own 404 page (normalized `notFoundPages` entry) */
export interface NotFoundScope {
  /** decoded, leading slash, no trailing slash, never "/", e.g. "/de" */
  prefix: string
  /** the 404 page, with the trailingSlash option applied, e.g. "/de/404/" */
  page: string
  /** named in the object form (not the list shorthand) */
  explicit: boolean
}

export interface NormalizedConfig extends Omit<GoatlyExtras, "notFoundPages"> {
  /** normalized sections, longest prefix first; undefined without the option */
  notFoundPages?: NotFoundScope[]
  siteMetadata: Record<string, unknown>
  plugins: PluginRef[]
  pathPrefix: string
  assetPrefix: string
  trailingSlash: "always" | "never" | "ignore"
  /** when `<Link>` prefetches pages (default: "viewport") */
  prefetch?: "viewport" | "intent" | false
  polyfill: boolean
  jsxRuntime: "automatic" | "classic"
  jsxImportSource?: string
  graphqlTypegen:
    | false
    | { typesOutputPath: string; generateOnBuild: boolean; documentSearchPaths: string[] }
  flags: Record<string, boolean>
  mapping: Record<string, string>
  proxy?: unknown
  developMiddleware?: (app: any) => void
  headers: Array<{ source: string; headers: Array<{ key: string; value: string }> }>
  /** Gatsby's Partytown proxy URLs (accepted, not used: goatly has no Partytown) */
  partytownProxiedURLs?: string[]
  adapter?: unknown
  [key: string]: unknown
}
