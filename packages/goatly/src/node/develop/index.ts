import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import sirv from "sirv"
import { createServer as createViteServer, isCSSRequest, type ViteDevServer } from "vite"
import { bootstrap, persistState } from "../bootstrap"
import { finishCaches } from "../cache"
import { apiRunnerNode, cascadeIdle, waitForCascade } from "../api-runner"
import { extractAndCompileQueries, forgetQueryFiles, type QueryProblem } from "../query/compile"
import { QueryDependencies } from "../query/dependencies"
import { graphqlEnvFile } from "../query/graphql-env"
import { graphqlForApis, runGraphQL } from "../query/graphql-runner"
import { emitter, store } from "../redux"
import { reporter } from "../reporter"
import type { ReporterTransport } from "../reporter-transports"
import { buildSchema, getSchema, schemaFingerprint } from "../schema"
import { pageQueryHash } from "../build/incremental"
import { createViteConfig } from "../vite/config"
import { getRenderer } from "../renderer"
import {
  getPageComponents,
  invalidateVirtualModule,
  scanJsxInJsPlugin,
  VIRTUAL,
} from "../vite/plugin"
import { clientEntry, ssrEntry } from "../vite/paths"
import { inlineJson } from "../../runtime/inline-json"
import { DATA_UPDATE_EVENT, DATA_VERSION_EVENT } from "../../runtime/data-update"
import { pick } from "../../runtime/router/utils"
import { pageFileExtensions } from "../internal-plugins/page-creator"
import { siteDirectory, slash, trailingSlashRedirect } from "../utils/paths"
import { DEV_STATEFUL_TRACE_ID, deletePage } from "../actions"
import { hasJobsBeingCreated, waitUntilJobsCreated } from "../actions/jobs"
import { HOST_PAGE_DATA } from "../build/page-data"
import { createApp } from "./express-compat"
import { createDevSsrRunner } from "./ssr-runner"
import { createHydrationReportListener, HYDRATION_EVENT } from "./hydration-report"
import { createDevErrors, type DevErrors } from "./dev-errors"
import { NodeChangeTracker } from "./node-change-tracker"
import { graphiqlHtml } from "./graphiql"
import { transformAroundMarkup } from "./page-markup"
import { localUrl } from "./local-url"
import { runtimeName } from "../utils/runtime"
import { compatEnv } from "../utils/env"
import type { Page } from "../types"
import {
  isKeptNotFoundMirror,
  isNotFoundPage,
  notFoundPagePaths,
  resolveNotFoundEntries,
  resolveNotFoundPages,
  runtimeNotFoundPages,
} from "../not-found-pages"
import { notFoundCandidates, notFoundLookupPath } from "../../runtime/not-found"

export interface DevelopOptions {
  directory: string
  host?: string
  port?: number
  verbose?: boolean
  open?: boolean
  prefixPaths?: boolean
  /** reporter transports (overrides `reporter` in gatsby-config) */
  reporter?: ReporterTransport | ReporterTransport[]
  /**
   * Called with the server once it listens, right before the ready message is printed – e.g. to
   * shut it down on a signal: from that message on, anyone may stop the process.
   */
  onReady?: (server: DevServer) => void
  /**
   * Runs inside another dev server instead of listening on a port (see `node/host.ts`): the host
   * passes the requests it does not answer itself to `DevServer.handle`.
   */
  embedded?: EmbeddedOptions
}

export interface EmbeddedOptions {
  /**
   * Path under which goatly's Vite dev server serves its modules and HMR socket, so they don't
   * collide with the host's own Vite dev server at `/` (default: "/__goatly/").
   */
  base?: string
  /**
   * The host's HTTP server: goatly's HMR socket is attached to it, under `base`. Without it the
   * socket listens on a port of its own (Vite's default for a server in middleware mode).
   */
  server?: http.Server
  /**
   * Whether the URL is a page of the host's, whatever goatly has for it. The browser runtime asks
   * for a page's data before it navigates there: for such a page, and for every URL goatly has no
   * page for, it gets the marker that makes it load the document instead.
   */
  isHostPage?(pathname: string): boolean
}

export interface DevServer {
  /** the HTTP server; undefined when embedded */
  server: http.Server | undefined
  vite: ViteDevServer
  port: number
  /**
   * Answers a request like the dev server does: pages, page-data, GraphiQL, what the site's
   * `onCreateDevServer` and `developMiddleware` added, the files in public/ and, under its base,
   * Vite's modules. `next` is called for what goatly has nothing for – when embedded also for URLs
   * without a page: whose 404 page they get is the host's to decide (see `renderNotFound`).
   */
  handle(req: http.IncomingMessage, res: http.ServerResponse, next?: (err?: unknown) => void): void
  /**
   * Answers with the site's 404 page for the request's URL (its section's, see `notFoundPages`),
   * status 404. `next` is called when the site has none.
   */
  renderNotFound(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    next: (err?: unknown) => void,
  ): void
  /** calls `listener` after data, pages or queries changed and the browsers were told */
  onDataUpdate(listener: () => void): () => void
  /** stops the server and persists nodes and caches */
  close(): Promise<void>
}

/** "/__goatly/" for "__goatly", "/__goatly" or "/__goatly/" */
function normalizeEmbeddedBase(base = "/__goatly/"): string {
  const trimmed = base.replace(/^\/+|\/+$/g, "")
  if (!trimmed) throw new Error('embedded.base must not be "/": the host serves its modules there')
  return `/${trimmed}/`
}

/**
 * Vite's dev-server URL of an absolute file outside the root: `/@fs/` + the path with forward
 * slashes (`/@fs/home/x/a.js`; on Windows `/@fs/D:/x/a.js`, where `/@fs${path}` would give
 * `/@fsD:/x/a.js`, which Vite can't load).
 */
function fsUrl(file: string): string {
  return `/@fs/${slash(file).replace(/^\//, "")}`
}

const isWindows = process.platform === "win32"
/** Windows paths are case-insensitive (NTFS), and their spelling can differ between sources */
const comparablePath = (p: string) => (isWindows ? p.toLowerCase() : p)

/**
 * The slashed spellings of a directory that paths of Vite's watcher can start with, comparable
 * with {@link comparablePath}: as given, and its real paths – Vite watches its root realpath'd,
 * which on Windows is fs.realpathSync.native, expanding 8.3 short names (C:/Users/RUNNER~1, e.g. in
 * %TEMP%, becomes C:/Users/runneradmin), or fs.realpathSync, keeping them.
 */
function watchedDirForms(dir: string): string[] {
  const forms = new Set([slash(dir)])
  for (const real of [fs.realpathSync, fs.realpathSync.native]) {
    try {
      forms.add(slash(real(dir)))
    } catch {
      // not there (yet)
    }
  }
  return [...forms].map(comparablePath)
}

/**
 * The client-only routes (pages with a matchPath), collected once per set of pages: a URL without
 * a page of its own is matched against them, and embedded in a host that is most of its requests.
 */
let matchRoutes: Array<{ path: string; page: Page }> | undefined
for (const type of ["CREATE_PAGE", "DELETE_PAGE"])
  emitter.on(type, () => {
    matchRoutes = undefined
  })

function findPageForPath(rawPath: string): Page | undefined {
  const { pages } = store.getState()
  let pathname = rawPath
  try {
    pathname = decodeURIComponent(rawPath)
  } catch {}
  const candidates = [pathname, pathname.endsWith("/") ? pathname.slice(0, -1) : `${pathname}/`]
  for (const c of candidates) {
    const page = pages.get(c)
    if (page) return page
  }
  if (!matchRoutes) {
    // (not the matchPaths of sections' 404 pages: unknown URLs of a section get its 404 page anyway)
    const notFound = notFoundPagePaths()
    matchRoutes = [...pages.values()]
      .filter((p) => p.matchPath && !notFound.has(p.path))
      .map((p) => ({ path: p.matchPath!, page: p }))
  }
  if (matchRoutes.length === 0) return undefined
  try {
    return (pick(matchRoutes, pathname) as any)?.route.page
  } catch {
    return undefined // (pick decodes again: a malformed %-escape matches no route)
  }
}

/** the page an unknown URL gets: the 404 page of its section (`notFoundPages`) or of the site */
function notFoundPage(rawPath: string): Page | undefined {
  const { pages } = store.getState()
  const pathname = notFoundLookupPath(rawPath)
  for (const p of notFoundCandidates(resolveNotFoundEntries(), pathname)) {
    const page = pages.get(p)
    if (page) return page
  }
  return pages.get("/404/")
}

/**
 * The URL Vite gets for an HTML document (transformIndexHtml), which it decodes: one whose path
 * has a malformed %-escape ("/100%") throws there. The documents here have no relative URLs, so
 * such a request is transformed as "/".
 */
function htmlUrl(url: string): string {
  try {
    decodeURIComponent(url.split(/[?#]/)[0]!)
    return url
  } catch {
    return "/"
  }
}

/** The browser's question of the development 404 page whether its URL has a document by now */
const DEV_NOT_FOUND_EVENT = "goatly:dev-not-found"
/** The answer that it has: the page loads the URL again */
const DEV_FOUND_EVENT = "goatly:dev-found"

/**
 * The 404 page of develop, for a URL without a page in a site without a 404 page. It starts the
 * site in the browser, as Gatsby's development 404 page does: the client entry (`clientScript`)
 * runs the site's `onClientEntry` and follows a browser redirect of the URL (createRedirect with
 * `redirectInBrowser`), as it does on the site's pages. The client renders nothing here
 * (`___devNotFound`): there is no page of the site to render, and its navigate() loads the
 * document. The open page is loaded again once the URL has a page: Vite's client reloads it when
 * the site's page components change (a page file was added), as it reloads the site's pages, and
 * the page asks whether its URL has a document now (`DEV_NOT_FOUND_EVENT`: a page that
 * createPages created from data), when it starts and after every data update. It has the data's
 * version (`dataVersion`), as the pages have (see DATA_VERSION_EVENT).
 */
function dev404Html(pathname: string, dataVersion: number, clientScript: string): string {
  const pages = [...store.getState().pages.keys()].sort()
  const list = pages
    .slice(0, 300)
    .map((p) => `<li><a href="${p}">${p}</a></li>`)
    .join("")
  return `<!doctype html><html><head><meta charset="utf-8"><title>404 – page not found</title><style>body{font-family:system-ui,sans-serif;max-width:48rem;margin:3rem auto;padding:0 1rem;line-height:1.5}code{background:#f2f2f2;padding:.1em .3em;border-radius:3px}</style></head><body><h1>404: page not found</h1><p>There's no page at <code>${pathname.replace(/</g, "&lt;")}</code> (development 404 page). Create a React component in <code>src/pages/404</code> to customize it.</p><p>${pages.length} pages exist:</p><ul>${list}</ul><script>window.___devNotFound=true;window.___dataVersion=${dataVersion}</script><script type="module" src="${clientScript}"></script></body></html>`
}

/**
 * Like Gatsby's dev server: the files in public/ – e.g. images and linked files that plugins write
 * to public/static (gatsby-remark-images, gatsby-remark-copy-linked-files, gatsby-plugin-sharp) or
 * files written in onPostBootstrap. Looked up on each request (files appear while the server runs).
 * Not HTML, directories or page-data: those may be left over from an earlier build, and develop
 * renders pages and page-data itself. (static/ is served by Vite, as its publicDir.)
 */
function publicFiles(publicDir: string) {
  const files = sirv(publicDir, { dev: true, dotfiles: true, etag: true, extensions: [] })
  return (req: any, res: any, next: any) => {
    if (req.method !== "GET" && req.method !== "HEAD") return next()
    const pathname: string = (req.url ?? "/").split("?")[0]
    if (
      pathname.endsWith("/") ||
      !path.extname(pathname) ||
      /\.html?$/i.test(pathname) ||
      pathname.startsWith("/page-data/")
    )
      return next()
    files(req, res, next)
  }
}

/**
 * `gatsby develop`: bootstrap, then serve pages through Vite with server-side rendering
 * of the requested page (same React tree as the client → correct hydration & useId).
 */
export async function develop(options: DevelopOptions) {
  process.env.NODE_ENV = "development"
  if (options.reporter) reporter.setTransports(options.reporter)
  const directory = siteDirectory(options.directory)
  const host = options.host ?? "localhost"
  let port = options.port ?? 8000
  const embedded = options.embedded
  const embeddedBase = embedded ? normalizeEmbeddedBase(embedded.base) : undefined
  const { queries } = await bootstrap({
    directory,
    command: "develop",
    host,
    port,
    verbose: options.verbose,
    prefixPaths: options.prefixPaths,
    hosted: !!embedded,
  })
  const { config } = store.getState()
  const devSSR = config.devSSR !== false

  /** the errors shown in the browser (set once Vite runs) */
  let devErrors: DevErrors | undefined
  let staticQueryProblems: QueryProblem[] = []

  /**
   * The node changes since query results were last checked: results whose dependencies they hit
   * are computed again (see refreshQueries)
   */
  const nodeChanges = new NodeChangeTracker()

  // ---- static queries --------------------------------------------------------------------
  const staticResults = new Map<string, unknown>()
  /** what each static query's result was computed from: its query, errors and dependencies */
  const staticRuns = new Map<
    string,
    { query: string; problems: QueryProblem[]; dependencies: QueryDependencies }
  >()
  let extraction: Promise<void> = Promise.resolve()
  /**
   * Resolves once changed source files are handled (their queries extracted again): until then
   * the page data may be from the old queries – e.g. for the reload of a page whose query was
   * fixed (see dev-errors.ts).
   */
  let filesSettled: Promise<void> = Promise.resolve()
  let settleFiles: (() => void) | undefined
  /**
   * Runs the static queries – with `isStale`, only those that are new, changed, failed or whose
   * dependencies changed (the others keep their results). Returns the hashes of the queries
   * whose results changed.
   */
  async function runStaticQueries(
    isStale?: (dependencies: QueryDependencies) => boolean,
  ): Promise<string[]> {
    const changed: string[] = []
    const queries = [...store.getState().staticQueryComponents.values()]
    for (const hash of staticRuns.keys())
      if (!store.getState().staticQueryComponents.has(hash)) staticRuns.delete(hash)
    await Promise.all(
      queries.map(async (sq) => {
        const last = staticRuns.get(sq.hash)
        if (
          isStale &&
          last &&
          last.query === sq.query &&
          !last.problems.length &&
          !isStale(last.dependencies)
        )
          return
        const dependencies = new QueryDependencies()
        const run = { query: sq.query, problems: [] as QueryProblem[], dependencies }
        staticRuns.set(sq.hash, run)
        const res = await runGraphQL(sq.query, {}, `sq--${sq.hash}`, dependencies)
        if (res.errors?.length) {
          reporter.error(
            `Error in static query (${sq.componentPath}):\n${res.errors.map((e) => e.message).join("\n")}`,
          )
          for (const e of res.errors)
            run.problems.push({ file: sq.componentPath, message: e.message })
        }
        // (a later refresh ran it again meanwhile: its result counts)
        if (staticRuns.get(sq.hash) !== run) return
        const prev = staticResults.get(sq.hash)
        if (JSON.stringify(prev) !== JSON.stringify(res.data)) changed.push(sq.hash)
        staticResults.set(sq.hash, res.data)
      }),
    )
    staticQueryProblems = queries.flatMap((sq) => staticRuns.get(sq.hash)?.problems ?? [])
    return changed
  }
  await runStaticQueries()

  // ---- page data -----------------------------------------------------------------------------
  /**
   * Each page's data, with the page and query it is for (`key`: computed again when they change)
   * and the nodes it read (refreshQueries drops the data that node changes made stale)
   */
  const pageDataCache = new Map<string, PageDataEntry>()
  interface PageDataEntry {
    key: string
    dependencies: QueryDependencies
    failed: boolean
    data?: Promise<any>
  }
  async function getPageData(page: Page) {
    await filesSettled
    await extraction
    const component = store.getState().components.get(page.componentPath)
    const key = `${page.componentChunkName}\0${pageQueryHash(page, component?.query)}`
    let cached = pageDataCache.get(page.path)
    if (cached?.key !== key) {
      const entry: PageDataEntry = { key, dependencies: new QueryDependencies(), failed: false }
      entry.data = (async () => {
        let data: unknown
        if (component?.query) {
          const res = await runGraphQL(
            component.query,
            { ...page, ...page.context },
            page.path,
            entry.dependencies,
          )
          if (res.errors?.length) {
            entry.failed = true
            reporter.error(
              `Error running page query for "${page.path}":\n${res.errors.map((e) => e.message).join("\n")}`,
            )
            devErrors?.pageQueryFailed(
              page.path,
              page.componentPath,
              res.errors.map((e) => e.message),
            )
          } else devErrors?.pageSucceeded("query", page.path)
          data = res.data
        } else devErrors?.pageSucceeded("query", page.path)
        return {
          componentChunkName: page.componentChunkName,
          path: page.path,
          ...(page.matchPath ? { matchPath: page.matchPath } : {}),
          result: { data, pageContext: page.context },
          staticQueryHashes: [],
          slicesMap: {},
        }
      })()
      pageDataCache.set(page.path, entry)
      entry.data.catch(() => {
        if (pageDataCache.get(page.path) === entry) pageDataCache.delete(page.path)
      })
      cached = entry
    }
    return cached.data!
  }
  // ---- vite ---------------------------------------------------------------------------------
  const app = createApp()
  // (embedded: the host's server answers, and passes requests on to `handle`)
  const httpServer = embedded ? undefined : http.createServer(app)
  const pluginCtx = {
    command: "develop" as const,
    buildHash: "develop",
    devSSR,
    getStaticQueryResult: (hash: string) => staticResults.get(hash),
  }
  const viteConfig = await createViteConfig({ stage: "develop", ctx: pluginCtx })
  const browserFiles = store
    .getState()
    .flattenedPlugins.map((p) => p.gatsbyBrowserPath)
    .filter(Boolean) as string[]
  const { config: siteConfig } = store.getState()
  const scanOptions = viteConfig.optimizeDeps?.rolldownOptions
  viteConfig.optimizeDeps = {
    ...viteConfig.optimizeDeps,
    rolldownOptions: {
      ...scanOptions,
      plugins: [
        ...[scanOptions?.plugins ?? []].flat(),
        scanJsxInJsPlugin({
          jsxRuntime: siteConfig.jsxRuntime,
          jsxImportSource: siteConfig.jsxImportSource,
        }),
      ],
    },
    entries: [
      ...new Set([
        ...[...getPageComponents().values()].map((c) => c.split("?")[0]!),
        ...browserFiles,
        clientEntry,
        // Vite's dependency scan treats the renderer's virtual ids like packages and does not look
        // into them when goatly is installed in node_modules: so it would not find what they
        // import (react-dom/client is CommonJS and must be pre-bundled)
        getRenderer().runtime.shared,
        getRenderer().runtime.client,
      ]),
    ].map(slash),
  }
  // embedded: Vite's modules and its HMR socket under a base of their own – the host's Vite dev
  // server has the same URLs (/@vite/client, /@fs/…, /src/…) at "/"
  if (embeddedBase) viteConfig.base = embeddedBase
  const hmrServer = embedded?.server ?? httpServer
  viteConfig.server = { ...viteConfig.server, hmr: hmrServer ? { server: hmrServer } : true }
  const vite: ViteDevServer = await createViteServer(viteConfig)
  const ssrRunner = createDevSsrRunner(vite.environments.ssr)
  devErrors = createDevErrors(
    vite,
    (pathname) => (findPageForPath(pathname) ?? notFoundPage(pathname))?.path,
  )
  devErrors.setSiteProblems("queries", queries.problems)
  devErrors.setSiteProblems("staticQueries", staticQueryProblems)
  vite.environments.client.hot.on(
    HYDRATION_EVENT,
    createHydrationReportListener((text) => reporter.warn(text)),
  )
  // an open development 404 page (see dev404Html): the same lookup as for the document
  vite.environments.client.hot.on(DEV_NOT_FOUND_EVENT, (data: any, client: any) => {
    const pathname: unknown = data?.pathname
    if (typeof pathname !== "string" || !pathname.startsWith("/")) return
    if (findPageForPath(pathname) ?? notFoundPage(pathname)) client.send(DEV_FOUND_EVENT, {})
  })
  /**
   * The version of the site's data, one more on each update (notifyClients): the documents have
   * the version of the page data they inline (`window.___dataVersion`), and the browser loads the
   * page's data again when an update or the answer to its question (DATA_VERSION_EVENT) has
   * another one (see onDataUpdate). (Vite's client doesn't keep the events that arrive before the
   * page listens.)
   */
  let dataVersion = 0
  vite.environments.client.hot.on(DATA_VERSION_EVENT, (_data: unknown, client: any) =>
    client.send(DATA_UPDATE_EVENT, { version: dataVersion }),
  )

  const clientWarmed = new Set<string>()
  /** Where renderPage puts the head HTML, replaced with the page's CSS after the render. */
  const DEV_CSS_MARKER = "<!--goatly-develop-css-->"
  async function collectCss(componentPath: string): Promise<string> {
    const seen = new Set<string>()
    const cssIds: string[] = []
    const visit = (mod: any) => {
      if (!mod || seen.has(mod.id ?? mod.url)) return
      seen.add(mod.id ?? mod.url)
      const file: string | undefined = mod.id?.split("?")[0]
      if (mod.id && isCSSRequest(mod.id) && !/[?&](inline|raw|url)\b/.test(mod.id))
        cssIds.push(mod.id)
      // The page's markup is left out of Vite's HTML transform (see transformAroundMarkup), which
      // allowed the files its URLs name: the browser requests an imported image (e.g. from outside
      // server.fs.allow) before the client has imported the module that imports it
      else if (
        file &&
        path.isAbsolute(file) &&
        (vite.config.assetsInclude(file) || /[?&]url\b/.test(mod.id))
      )
        vite.environments.client.addSafeModule(mod.id)
      for (const dep of mod.importedModules ?? []) visit(dep)
    }
    const toUrl = (file: string) =>
      slash(file).startsWith(`${slash(directory)}/`)
        ? `/${slash(path.relative(directory, file))}`
        : fsUrl(file)
    // page component + gatsby-ssr files: SSR module graph
    for (const file of [componentPath.split("?")[0]!, ssrEntry]) {
      for (const mod of vite.environments.ssr.moduleGraph.getModulesByFile(slash(file)) ?? [])
        visit(mod)
    }
    // gatsby-browser files (global styles): client module graph
    for (const file of browserFiles) {
      if (!clientWarmed.has(file)) {
        clientWarmed.add(file)
        try {
          await vite.environments.client.transformRequest(toUrl(file))
        } catch {}
      }
      for (const mod of vite.environments.client.moduleGraph.getModulesByFile(slash(file)) ?? [])
        visit(mod)
    }
    const styles = await Promise.all(
      [...new Set(cssIds)].map(async (id) => {
        try {
          const url = toUrl(id.split("?")[0]!)
          const res = await vite.transformRequest(`${url}${url.includes("?") ? "&" : "?"}direct`)
          return `<style type="text/css" data-vite-dev-id="${id}">${res?.code ?? ""}</style>`
        } catch {
          return ""
        }
      }),
    )
    return styles.join("")
  }

  async function renderHtml(
    url: string,
    page: Page,
    status = 200,
  ): Promise<{ status: number; html: string }> {
    // (read before the page data: an update that ends meanwhile makes the page load it again)
    const version = dataVersion
    const pageData = await getPageData(page)
    const clientScript = fsUrl(clientEntry)
    let html: string
    let markup: string[] = []
    if (devSSR) {
      try {
        const mod = await ssrRunner.import(ssrEntry)
        const rendered = await mod.renderPage({
          pagePath: page.path,
          url: url.split("?")[0],
          // the page is the 404 page of another URL (the SSR runner's copy of the list of 404
          // pages may be older than the browser's)
          notFound: status === 404 && isNotFoundPage(page.path),
          pageData,
          scripts: [clientScript],
          headHtml: DEV_CSS_MARKER,
          inlinePageData: true,
          dataVersion: version,
          buildHash: "develop",
          generator: config.generatorMeta !== false && "goatly (develop)",
        })
        // the page's CSS, collected once the page has rendered: the render loads the page
        // component and the components it imports lazily, and only then are their CSS imports in
        // the module graph (collected before, the first render of a page had none of its CSS and
        // showed unstyled until the client bundle had loaded). The marker is in <head>, before
        // the body: the first occurrence is it.
        const css = await collectCss(page.componentPath)
        html = rendered.html.replace(DEV_CSS_MARKER, () => css)
        markup = rendered.markup
        devErrors?.pageSucceeded("ssr", page.path)
      } catch (e) {
        // (the module runner maps the stack to the source files, see createDevSsrRunner: mapped
        // again with vite.ssrFixStacktrace, its positions would be wrong)
        reporter.error({
          context: {
            sourceMessage: `There was an error server-rendering "${page.path}" – falling back to client-side rendering`,
          },
          error: e,
        })
        devErrors?.serverRenderFailed(page.path, e)
        html = shellHtml(page.path, pageData, version, clientScript)
      }
    } else html = shellHtml(page.path, pageData, version, clientScript)
    return {
      status,
      html: await transformAroundMarkup(html, markup, (h) =>
        vite.transformIndexHtml(htmlUrl(url), h),
      ),
    }
  }

  function shellHtml(pagePath: string, pageData: unknown, version: number, clientScript: string) {
    // client-side rendering only (SSR disabled or failed)
    return `<!DOCTYPE html><html><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1, shrink-to-fit=no"/></head><body><div id="___gatsby"></div><script>window.pagePath=${inlineJson(pagePath)};window.___pageData=${inlineJson(pageData)};window.___dataVersion=${version};</script><script type="module" src="${clientScript}"></script></body></html>`
  }

  // ---- middlewares ---------------------------------------------------------------------------
  app.use(async (req: any, res: any, next: any) => {
    const pathname: string = (req.url ?? "/").split("?")[0]
    try {
      if (pathname === "/___graphql" || pathname === "/__graphql") {
        if (req.method === "GET" && !req.query.query)
          return res.type("html").send(graphiqlHtml(pathname))
        let body: any = {}
        if (req.method === "POST") {
          const chunks: Buffer[] = []
          for await (const chunk of req) chunks.push(chunk)
          body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")
        } else
          body = {
            query: req.query.query,
            variables: req.query.variables ? JSON.parse(req.query.variables) : {},
          }
        const result = await runGraphQL(body.query, body.variables ?? {}, "/___graphql")
        return res.json({
          ...result,
          errors: result.errors?.map((e: any) => ({
            message: e.message,
            locations: e.locations,
            path: e.path,
          })),
        })
      }
      if (pathname === "/__refresh" && req.method === "POST") {
        if (
          compatEnv("ENABLE_GOATLY_REFRESH_ENDPOINT") ||
          compatEnv("GOATLY_EXPERIMENTAL_ENABLE_REFRESH")
        ) {
          const chunks: Buffer[] = []
          for await (const chunk of req) chunks.push(chunk)
          let webhookBody = {}
          try {
            webhookBody = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")
          } catch {}
          activeSourcing++
          try {
            await reloadData(webhookBody)
          } finally {
            activeSourcing--
          }
          // (the new customization also applies when no node changed)
          scheduleRefresh()
          return res.status(200).send("ok")
        }
        return res
          .status(404)
          .send(
            "Refresh endpoint disabled. Set ENABLE_GOATLY_REFRESH_ENDPOINT=true (or ENABLE_GATSBY_REFRESH_ENDPOINT=true)",
          )
      }
      if (pathname.startsWith("/page-data/")) {
        if (pathname === "/page-data/app-data.json")
          return res.json({ webpackCompilationHash: "develop" })
        const sq = /^\/page-data\/sq\/d\/(.+)\.json$/.exec(pathname)
        if (sq) return res.json({ data: staticResults.get(sq[1]!) })
        const m = /^\/page-data\/(.*)\/page-data\.json$/.exec(pathname)
        if (m) {
          const raw = m[1] === "index" ? "/" : `/${m[1]}`
          res.setHeader("Cache-Control", "no-store")
          // embedded: a page of the host's (which may also be one of goatly's), or no page at all
          const page = embedded?.isHostPage?.(raw) ? undefined : findPageForPath(raw)
          if (!page && embedded) return res.type("json").send(HOST_PAGE_DATA)
          if (!page) return res.status(404).json({})
          return res.json(await getPageData(page))
        }
      }
    } catch (e) {
      return next(e)
    }
    next()
  })
  // A page's images may be requested before their jobs are created: gatsby-plugin-sharp registers
  // its lazy images (served by its onCreateDevServer middleware) when CREATE_JOB_V2 is dispatched,
  // which in Gatsby happens in the resolver, here once the job's inputs are hashed. So a request
  // for a /static/ file that doesn't exist yet waits for the jobs being created that may write it
  const staticFilesDir = store.getState().program.publicDir
  app.use(async (req: any, _res: any, next: any) => {
    if ((req.method === "GET" || req.method === "HEAD") && hasJobsBeingCreated()) {
      let pathname = (req.url ?? "").split("?")[0]!
      try {
        pathname = decodeURIComponent(pathname)
      } catch {}
      const file = path.join(staticFilesDir, pathname)
      if (pathname.startsWith("/static/") && !fs.existsSync(file)) await waitUntilJobsCreated(file)
    }
    next()
  })
  await apiRunnerNode("onCreateDevServer", { app, store, graphql: graphqlForApis })
  if (typeof config.developMiddleware === "function") config.developMiddleware(app)
  const servePublicFiles = publicFiles(store.getState().program.publicDir)
  // public/static (processed images, copied files) before Vite, whose publicDir static/ makes it
  // warn about every /static/… URL ("Files in the public directory are served at the root path").
  // A file of the site's own static/static/ is Vite's to serve (public/ may hold an older copy of
  // it from a build)
  const siteStatic = path.join(directory, "static")
  app.use((req: any, res: any, next: any) => {
    const url: string = req.url ?? ""
    if (!url.startsWith("/static/")) return next()
    let pathname = url.split("?")[0]!
    try {
      pathname = decodeURIComponent(pathname)
    } catch {}
    const own = path.join(siteStatic, pathname)
    if (own.startsWith(`${siteStatic}${path.sep}`) && fs.existsSync(own)) return next()
    servePublicFiles(req, res, next)
  })
  if (embeddedBase) {
    // only what is under the base: in middleware mode Vite also answers URLs outside of it, which
    // are the host's here
    app.use(embeddedBase.slice(0, -1), (req: any, res: any, next: any) => {
      const url: string = req.url ?? ""
      vite.middlewares(req, res, (err?: unknown) => {
        // (Vite's base middleware removed the base from the URL)
        req.url = url
        next(err)
      })
    })
  } else app.use(vite.middlewares)
  app.use(servePublicFiles)
  app.use(async (req: any, res: any, next: any) => {
    if (req.method !== "GET" && req.method !== "HEAD") return next()
    const accept = String(req.headers.accept ?? "")
    const pathname: string = (req.url ?? "/").split("?")[0]
    if (!accept.includes("text/html") && !pathname.endsWith("/") && path.extname(pathname))
      return next()
    try {
      // like Gatsby's dev server: redirect to the URL form the trailingSlash option asks for
      const canonical = trailingSlashRedirect(pathname, store.getState().config.trailingSlash)
      if (canonical && findPageForPath(canonical)) {
        const search = (req.url ?? "").slice(pathname.length)
        return res.redirect(301, `${canonical}${search}`)
      }
      const page = findPageForPath(pathname)
      // (embedded: whose 404 page an unknown URL gets is the host's to decide)
      if (!page && embedded) return next()
      const url: string = req.url ?? pathname
      if (!page) {
        // the site's 404 page, else the development 404 page (with Vite's client and the plugins'
        // tags, as for the pages)
        const html =
          (await notFoundHtml(url)) ??
          (await vite.transformIndexHtml(
            htmlUrl(url),
            dev404Html(pathname, dataVersion, fsUrl(clientEntry)),
          ))
        return res.status(404).type("html").send(html)
      }
      const { html } = await renderHtml(url, page)
      res.status(200).type("html").send(html)
    } catch (e) {
      next(e)
    }
  })

  /** the HTML of the site's 404 page for a URL (its section's); undefined when the site has none */
  async function notFoundHtml(url: string): Promise<string | undefined> {
    const page = notFoundPage(url.split("?")[0]!)
    return page && (await renderHtml(url, page, 404)).html
  }

  /** the site's 404 page for the request's URL, with status 404; `next` when the site has none */
  function renderNotFound(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    next: (err?: unknown) => void,
  ) {
    notFoundHtml(req.url ?? "/").then((html) => {
      if (html === undefined) return next()
      res.statusCode = 404
      res.setHeader("Content-Type", "text/html; charset=utf-8")
      res.end(html)
    }, next)
  }

  // ---- watching & data refresh --------------------------------------------------------------
  let refreshing = false
  /** /__refresh requests running sourceNodes */
  let activeSourcing = 0
  let refreshTimer: NodeJS.Timeout | undefined
  let queued = false
  const dataUpdateListeners = new Set<() => void>()
  const notifyClients = () => {
    vite.environments.client.hot.send({
      type: "custom",
      event: DATA_UPDATE_EVENT,
      data: { version: ++dataVersion },
    })
    for (const listener of dataUpdateListeners) {
      try {
        listener()
      } catch (e) {
        reporter.error(e)
      }
    }
  }

  /**
   * Compiles the queries again (from the changed files), then drops the stale query results: all
   * of them with `all` (the schema changed, or the data was reloaded), else those whose nodes
   * changed and those that failed
   */
  async function refreshQueries(all = false) {
    extraction = (async () => {
      const compiled = await extractAndCompileQueries()
      devErrors?.setSiteProblems("queries", compiled.problems)
    })()
    await extraction
    const isStale = nodeChanges.takeChanges()
    nodesChecked = refreshing
    const { pages } = store.getState()
    for (const [pagePath, entry] of pageDataCache) {
      if (all || entry.failed || !pages.has(pagePath) || isStale(entry.dependencies))
        pageDataCache.delete(pagePath)
    }
    const changed = await runStaticQueries(all ? undefined : isStale)
    devErrors?.setSiteProblems("staticQueries", staticQueryProblems)
    for (const hash of changed)
      await invalidateVirtualModule(vite, `${VIRTUAL.staticQueryPrefix}${hash}`)
  }

  async function refreshPages() {
    const before = new Map(store.getState().pages)
    const createdBefore = [...before.values()]
      .filter((p) => !p.isCreatedByStatefulCreatePages)
      .map((p) => p.path)
    const touched = new Set<string>()
    const onCreate = (action: any) => touched.add(action.payload.path)
    emitter.on("CREATE_PAGE", onCreate)
    try {
      await apiRunnerNode("createPages", {
        graphql: graphqlForApis,
        traceId: "dev-createPages",
        waitForCascadingActions: true,
      })
      await waitForCascade("dev-createPages")
    } finally {
      emitter.off("CREATE_PAGE", onCreate)
    }
    const unflagged = new Set(createdBefore)
    const kept = (p: string) =>
      touched.has(p) || (!unflagged.has(p) && store.getState().pages.has(p))
    for (const p of createdBefore) {
      if (touched.has(p)) continue
      // prod-404-500 mirrors /404/ to /404.html (and /500/ to /500.html) only when that page is
      // created: the mirror stays while its page does (Gatsby exempts /404.html here). The same
      // for its copies of sections' 404 pages (`<section>/404.html`)
      const page = store.getState().pages.get(p)
      if (page && isKeptNotFoundMirror(page, kept)) continue
      deletePage({ path: p })
    }
    const componentsChanged =
      [...getPageComponents().keys()].sort().join() !==
      [...new Set([...before.values()].map((p) => p.componentChunkName))].sort().join()
    if (componentsChanged) await invalidateVirtualModule(vite, VIRTUAL.asyncRequires)
    await syncNotFoundPages()
  }

  // the sections' 404 pages (`notFoundPages`) follow the pages: a new list for the browser, and
  // problems (a missing 404 page) are reported again when they change
  let notFoundJson = JSON.stringify(runtimeNotFoundPages())
  let notFoundReport = resolveNotFoundPages().problems.join("\n") // (reported by bootstrap)
  async function syncNotFoundPages() {
    const json = JSON.stringify(runtimeNotFoundPages())
    if (json !== notFoundJson) {
      notFoundJson = json
      await invalidateVirtualModule(vite, VIRTUAL.notFoundPages)
    }
    const report = resolveNotFoundPages().problems.join("\n")
    if (report && report !== notFoundReport) reporter.warn(report)
    notFoundReport = report
  }

  /**
   * The running refresh checked the node changes: a node change after that is not internal to it
   * (e.g. a source plugin's watcher) and needs another refresh
   */
  let nodesChecked = false
  /** data was reloaded (/__refresh) since the last refresh: every query result is stale */
  let dataReloaded = false
  /** the running refresh (onDataChange), resolved when it ends */
  let runningRefresh: Promise<void> | undefined
  /** a running data reload (/__refresh): no schema is built meanwhile */
  let reloading: Promise<unknown> | undefined

  /**
   * Gatsby's data reload: createSchemaCustomization again on a cleared customization (e.g. types a
   * source plugin declares from a remote content model), then sourcing. The schema is built after
   * it (types a plugin still declares in sourceNodes are back by then). One reload at a time, and
   * not while a refresh builds the schema with the current customization.
   */
  async function reloadData(webhookBody: unknown) {
    // oxlint-disable-next-line no-unmodified-loop-condition -- reassigned by the running refresh / reload while awaited
    while (runningRefresh || reloading)
      await Promise.all([runningRefresh, reloading?.catch(() => {})])
    // (the resolvers may give other results for the same nodes, e.g. with a new resolver context,
    // or read remote data: the next refresh computes every query result again)
    dataReloaded = true
    const run = (async () => {
      store.dispatch({ type: "CLEAR_SCHEMA_CUSTOMIZATION" })
      await apiRunnerNode("createSchemaCustomization", {
        traceId: "refresh-createSchemaCustomization",
      })
      await apiRunnerNode("sourceNodes", {
        traceId: "refresh-sourceNodes",
        waitForCascadingActions: true,
        webhookBody,
      })
    })()
    reloading = run
    try {
      await run
    } finally {
      if (reloading === run) reloading = undefined
    }
  }

  async function onDataChange() {
    if (refreshing) {
      queued = true
      return
    }
    refreshing = true
    let refreshEnded!: () => void
    runningRefresh = new Promise((resolve) => (refreshEnded = resolve))
    let activity: ReturnType<typeof reporter.activityTimer> | undefined
    try {
      await waitForCascade()
      // oxlint-disable-next-line no-unmodified-loop-condition -- reassigned by the running reload while awaited
      while (reloading) await reloading.catch(() => {})
      activity = reporter.activityTimer("refreshing data")
      activity.start()
      const reloaded = dataReloaded
      dataReloaded = false
      const schemaBefore = schemaFingerprint(getSchema())
      await buildSchema()
      await refreshPages()
      await refreshQueries(reloaded || schemaFingerprint(getSchema()) !== schemaBefore)
      notifyClients()
      activity.end()
    } catch (e) {
      // (it would be reported as running for the rest of the session otherwise)
      if (activity) reporter.endActivity(activity, "failed")
      reporter.error(e)
    } finally {
      refreshing = false
      nodesChecked = false
      runningRefresh = undefined
      refreshEnded()
      if (queued) {
        queued = false
        scheduleRefresh()
      }
    }
  }
  function scheduleRefresh() {
    clearTimeout(refreshTimer)
    refreshTimer = setTimeout(onDataChange, 50)
  }
  // (the payload last: reading a linked parent's payload makes a copy of it)
  const isInternal = (action: any) =>
    action.plugin?.name === "internal-data-bridge" || action.payload?.internal?.type === "SitePage"
  for (const type of [
    "CREATE_NODE",
    "DELETE_NODE",
    "ADD_FIELD_TO_NODE",
    "ADD_CHILD_NODE_TO_PARENT_NODE",
  ]) {
    emitter.on(type, (action: any) => {
      // (a refresh's own changes come before it checked the node changes)
      if ((refreshing && !nodesChecked) || isInternal(action)) return
      if (refreshing) queued = true
      else scheduleRefresh()
    })
  }

  const pageDirs = store
    .getState()
    .flattenedPlugins.filter((p) => p.name === "gatsby-plugin-page-creator")
    .flatMap((p) => watchedDirForms(p.resolve))
  const pageExtensions = new Set(pageFileExtensions())
  let fileTimer: NodeJS.Timeout | undefined
  const pendingFiles = new Set<string>()
  let pageFilesChanged = false
  const directoryForms = watchedDirForms(directory)
  const restartFiles = directoryForms.flatMap((d) =>
    ["gatsby-config", "gatsby-node"].map((b) => `${d}/${comparablePath(b)}`),
  )
  // the GraphQL types goatly writes itself (after query extraction)
  const envFile = graphqlEnvFile(directory, store.getState().config.gqlTada)
  const generatedFiles = envFile
    ? watchedDirForms(path.dirname(envFile)).map(
        (d) => `${d}/${comparablePath(path.basename(envFile))}`,
      )
    : []
  vite.watcher.on("all", (event, file) => {
    const f = slash(file)
    if (f.includes("/node_modules/") || f.includes("/.cache/") || f.includes("/public/")) return
    // (the watcher's spelling of the path, e.g. without 8.3 short names on Windows)
    const key = comparablePath(f)
    if (generatedFiles.includes(key)) return
    if (restartFiles.some((r) => key.startsWith(`${r}.`))) {
      reporter.warn(`${path.basename(f)} changed – restart "goatly develop" to apply the change.`)
      return
    }
    // page files of any page extension, e.g. .mdx from resolvableExtensions
    const pageFile =
      (event === "add" || event === "unlink") &&
      pageDirs.some((d) => key.startsWith(`${d}/`)) &&
      pageExtensions.has(path.extname(f))
    if (!pageFile && !/\.(m|c)?[jt]sx?$/.test(f)) return
    if (pageFile) pageFilesChanged = true
    pendingFiles.add(f)
    devErrors?.sourceChanged()
    if (!settleFiles) filesSettled = new Promise((resolve) => (settleFiles = resolve))
    clearTimeout(fileTimer)
    fileTimer = setTimeout(async () => {
      const files = [...pendingFiles]
      pendingFiles.clear()
      const pagesChanged = pageFilesChanged
      pageFilesChanged = false
      try {
        if (pagesChanged) {
          const state = store.getState()
          for (const page of state.pages.values()) {
            if (
              page.isCreatedByStatefulCreatePages &&
              !fs.existsSync(page.componentPath.split("?")[0]!)
            )
              deletePage(page)
          }
          await apiRunnerNode("createPagesStatefully", {
            graphql: graphqlForApis,
            traceId: DEV_STATEFUL_TRACE_ID,
            waitForCascadingActions: true,
          })
          await refreshPages()
          await invalidateVirtualModule(vite, VIRTUAL.asyncRequires)
          notifyClients()
        }
        if (files.length) {
          const before = JSON.stringify(
            [...store.getState().components.values()].map((c) => c.query),
          )
          forgetQueryFiles(files)
          await refreshQueries()
          const after = JSON.stringify(
            [...store.getState().components.values()].map((c) => c.query),
          )
          if (before !== after) notifyClients()
        }
      } catch (e) {
        reporter.error(e)
      } finally {
        // (files changed meanwhile: settled by their own run)
        if (pendingFiles.size === 0) {
          settleFiles?.()
          settleFiles = undefined
        }
      }
    }, 60)
  })

  // ---- listen ----------------------------------------------------------------------------------
  if (httpServer) {
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        await new Promise<void>((resolve, reject) => {
          httpServer.once("error", reject)
          httpServer.listen(port, host, () => {
            httpServer.off("error", reject)
            resolve()
          })
        })
        break
      } catch (e: any) {
        if (e?.code !== "EADDRINUSE") throw e
        reporter.warn(`Port ${port} is in use, trying ${port + 1}`)
        port++
      }
    }
    store.dispatch({ type: "SET_PROGRAM", payload: { port } })
  }
  const url = localUrl(host, port)
  // (null in middleware mode: Vite DevTools builds links, e.g. its auth link, from it, else from
  // Vite's default port)
  if (httpServer) vite.resolvedUrls = { local: [url], network: [] }
  const devServer: DevServer = {
    server: httpServer,
    vite,
    port,
    handle: (req, res, next) => app(req, res, next),
    renderNotFound,
    onDataUpdate(listener) {
      dataUpdateListeners.add(listener)
      return () => dataUpdateListeners.delete(listener)
    },
    async close() {
      await ssrRunner.close()
      await vite.close()
      if (httpServer) {
        const closed = new Promise((r) => httpServer.close(r))
        // (keep-alive connections of open browser tabs would keep the server open)
        httpServer.closeAllConnections?.()
        await closed
      }
      // keep nodes and plugin caches for the next run (the sqlite store buffers writes) – only a
      // settled state: nodes of a refresh still running would be restored half-transformed (not
      // kept: the next start reverts the session's plugin cache writes)
      if (!refreshing && activeSourcing === 0 && cascadeIdle()) await persistState()
      else
        reporter.warn(
          "Data was still being refreshed: this session's nodes and caches are not kept",
        )
      finishCaches()
    },
  }
  options.onReady?.(devServer)
  const viteVersion = (await import("vite")).version
  if (embedded) {
    // (the host prints where the site is)
    reporter.info(
      `development server ready on ${runtimeName} (Vite ${viteVersion}), embedded under ${embeddedBase}`,
    )
    return devServer
  }
  reporter.log("")
  reporter.success(
    `You can now view your site in the browser:\n\n  ${url}\n\n  View GraphiQL, an in-browser IDE, to explore your site's data and schema\n\n  ${url}___graphql\n`,
  )
  reporter.info(`development server running on ${runtimeName} (Vite ${viteVersion})`)
  return devServer
}
