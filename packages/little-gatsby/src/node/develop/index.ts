import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import { createServer as createViteServer, isCSSRequest, type ViteDevServer } from "vite"
import { bootstrap, persistState } from "../bootstrap"
import { apiRunnerNode, waitForCascade } from "../api-runner"
import { extractAndCompileQueries } from "../query/compile"
import { clearDocumentCache, graphqlForApis, runGraphQL } from "../query/graphql-runner"
import { emitter, store } from "../redux"
import { reporter } from "../reporter"
import type { ReporterTransport } from "../reporter-transports"
import { buildSchema } from "../schema"
import { createViteConfig } from "../vite/config"
import { getPageComponents, invalidateVirtualModule, VIRTUAL } from "../vite/plugin"
import { clientEntry, ssrEntry } from "../vite/paths"
import { pick } from "../../runtime/router/utils"
import { slash } from "../utils/paths"
import { deletePage } from "../actions"
import { createApp } from "./express-compat"
import { graphiqlHtml } from "./graphiql"
import { runtimeName } from "../utils/runtime"
import type { Page } from "../types"
import sirv from "sirv"
import {
  createPartytownSnippet,
  handlePartytownProxy,
  partytownLibDir,
  PARTYTOWN_LIB_DIR,
} from "../partytown"

export interface DevelopOptions {
  directory: string
  host?: string
  port?: number
  verbose?: boolean
  open?: boolean
  prefixPaths?: boolean
  /** reporter transports (overrides `reporter` in gatsby-config) */
  reporter?: ReporterTransport | ReporterTransport[]
}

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
  const routes = [...pages.values()]
    .filter((p) => p.matchPath)
    .map((p) => ({ path: p.matchPath!, page: p }))
  const matched = pick(routes, pathname) as any
  return matched?.route.page
}

function notFoundPage(): Page | undefined {
  const { pages } = store.getState()
  return pages.get("/404.html") ?? pages.get("/404/")
}

function dev404Html(pathname: string): string {
  const pages = [...store.getState().pages.keys()].sort()
  const list = pages
    .slice(0, 300)
    .map((p) => `<li><a href="${p}">${p}</a></li>`)
    .join("")
  return `<!doctype html><html><head><meta charset="utf-8"><title>404 – page not found</title><style>body{font-family:system-ui,sans-serif;max-width:48rem;margin:3rem auto;padding:0 1rem;line-height:1.5}code{background:#f2f2f2;padding:.1em .3em;border-radius:3px}</style></head><body><h1>404: page not found</h1><p>There's no page at <code>${pathname.replace(/</g, "&lt;")}</code> (development 404 page). Create a React component in <code>src/pages/404</code> to customize it.</p><p>${pages.length} pages exist:</p><ul>${list}</ul></body></html>`
}

/**
 * `gatsby develop`: bootstrap, then serve pages through Vite with server-side rendering
 * of the requested page (same React tree as the client → correct hydration & useId).
 */
export async function develop(options: DevelopOptions) {
  process.env.NODE_ENV = "development"
  if (options.reporter) reporter.setTransports(options.reporter)
  const directory = path.resolve(options.directory)
  const host = options.host ?? "localhost"
  let port = options.port ?? 8000
  await bootstrap({
    directory,
    command: "develop",
    host,
    port,
    verbose: options.verbose,
    prefixPaths: options.prefixPaths,
  })
  const { config } = store.getState()
  const devSSR = config.devSSR !== false

  // ---- static queries --------------------------------------------------------------------
  const staticResults = new Map<string, unknown>()
  let extraction: Promise<void> = Promise.resolve()
  async function runStaticQueries(): Promise<string[]> {
    const changed: string[] = []
    await Promise.all(
      [...store.getState().staticQueryComponents.values()].map(async (sq) => {
        const res = await runGraphQL(sq.query, {}, `sq--${sq.hash}`)
        if (res.errors?.length)
          reporter.error(
            `Error in static query (${sq.componentPath}):\n${res.errors.map((e) => e.message).join("\n")}`,
          )
        const prev = staticResults.get(sq.hash)
        if (JSON.stringify(prev) !== JSON.stringify(res.data)) changed.push(sq.hash)
        staticResults.set(sq.hash, res.data)
      }),
    )
    return changed
  }
  await runStaticQueries()

  // ---- page data -----------------------------------------------------------------------------
  const pageDataCache = new Map<string, Promise<any>>()
  async function getPageData(page: Page) {
    let cached = pageDataCache.get(page.path)
    if (!cached) {
      cached = (async () => {
        await extraction
        const state = store.getState()
        const component = state.components.get(page.componentPath)
        let data: unknown
        if (component?.query) {
          const res = await runGraphQL(component.query, { ...page, ...page.context }, page.path)
          if (res.errors?.length) {
            reporter.error(
              `Error running page query for "${page.path}":\n${res.errors.map((e) => e.message).join("\n")}`,
            )
          }
          data = res.data
        }
        const sliceNames = [...state.slices.keys()]
        return {
          componentChunkName: page.componentChunkName,
          path: page.path,
          ...(page.matchPath ? { matchPath: page.matchPath } : {}),
          result: { data, pageContext: page.context },
          staticQueryHashes: [],
          slicesMap: { ...Object.fromEntries(sliceNames.map((n) => [n, n])), ...page.slices },
        }
      })()
      pageDataCache.set(page.path, cached)
      cached.catch(() => pageDataCache.delete(page.path))
    }
    return cached
  }
  async function getSliceData(name: string) {
    const state = store.getState()
    const slice = state.slices.get(name)
    if (!slice) return undefined
    const component = state.components.get(slice.componentPath)
    let data: unknown
    if (component?.query)
      data = (await runGraphQL(component.query, { ...slice.context }, `slice--${name}`)).data
    return {
      componentChunkName: slice.componentChunkName,
      result: { data, sliceContext: slice.context },
    }
  }

  // ---- vite ---------------------------------------------------------------------------------
  const app = createApp()
  const httpServer = http.createServer(app)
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
  viteConfig.optimizeDeps = {
    ...viteConfig.optimizeDeps,
    entries: [
      ...new Set([
        ...[...getPageComponents().values()].map((c) => c.split("?")[0]!),
        ...browserFiles,
        clientEntry,
      ]),
    ].map(slash),
  }
  viteConfig.server = { ...viteConfig.server, hmr: { server: httpServer } }
  const vite: ViteDevServer = await createViteServer(viteConfig)
  const ssrEnv: any = vite.environments.ssr

  const clientWarmed = new Set<string>()
  async function collectCss(componentPath: string): Promise<string> {
    const seen = new Set<string>()
    const cssIds: string[] = []
    const visit = (mod: any) => {
      if (!mod || seen.has(mod.id ?? mod.url)) return
      seen.add(mod.id ?? mod.url)
      if (mod.id && isCSSRequest(mod.id) && !/[?&](inline|raw|url)\b/.test(mod.id))
        cssIds.push(mod.id)
      for (const dep of mod.importedModules ?? []) visit(dep)
    }
    const toUrl = (file: string) =>
      slash(file).startsWith(`${slash(directory)}/`)
        ? `/${slash(path.relative(directory, file))}`
        : `/@fs${slash(file)}`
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

  let partytownSnippet: ((forward: string[]) => string) | undefined
  let partytownSnippetKey = ""
  async function getPartytownSnippet() {
    const proxiedURLs = store.getState().config.partytownProxiedURLs ?? []
    const key = JSON.stringify(proxiedURLs)
    if (!partytownSnippet || key !== partytownSnippetKey) {
      partytownSnippet = await createPartytownSnippet({ basePath: "", proxiedURLs })
      partytownSnippetKey = key
    }
    return partytownSnippet
  }

  async function renderHtml(
    url: string,
    page: Page,
    status = 200,
  ): Promise<{ status: number; html: string }> {
    const pageData = await getPageData(page)
    const slices: Record<string, unknown> = {}
    for (const name of new Set(Object.values(pageData.slicesMap ?? {}) as string[]))
      slices[name] = await getSliceData(name)
    const clientScript = `/@fs${slash(clientEntry)}`
    let html: string
    if (devSSR) {
      try {
        const mod = await ssrEnv.runner.import(ssrEntry)
        const rendered = await mod.renderPage({
          pagePath: page.path,
          url: url.split("?")[0],
          pageData,
          slices,
          scripts: [clientScript],
          headHtml: await collectCss(page.componentPath),
          inlinePageData: true,
          buildHash: "develop",
          generator: "little-gatsby (develop)",
          partytownSnippet: await getPartytownSnippet(),
        })
        html = rendered.html
      } catch (e) {
        if (e instanceof Error) vite.ssrFixStacktrace(e)
        reporter.error({
          context: {
            sourceMessage: `There was an error server-rendering "${page.path}" – falling back to client-side rendering`,
          },
          error: e,
        })
        html = shellHtml(page.path, pageData, clientScript)
      }
    } else html = shellHtml(page.path, pageData, clientScript)
    return { status, html: await vite.transformIndexHtml(url, html) }
  }

  function shellHtml(pagePath: string, pageData: unknown, clientScript: string) {
    // client-side rendering only (SSR disabled or failed)
    return `<!DOCTYPE html><html><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1, shrink-to-fit=no"/></head><body><div id="___gatsby"></div><script>window.pagePath=${JSON.stringify(pagePath)};window.___pageData=${JSON.stringify(pageData).replace(/</g, "\\u003c")};</script><script type="module" src="${clientScript}"></script></body></html>`
  }

  // ---- middlewares ---------------------------------------------------------------------------
  // Partytown (off-main-thread scripts): library files and the third-party script proxy
  const partytownLib = sirv(await partytownLibDir(), { dev: true })
  const partytownPrefix = `/${PARTYTOWN_LIB_DIR}/`
  app.use(async (req: any, res: any, next: any) => {
    const url: string = req.url ?? "/"
    if (url.startsWith(partytownPrefix)) {
      req.url = url.slice(partytownPrefix.length - 1)
      return partytownLib(req, res, () => {
        req.url = url
        next()
      })
    }
    try {
      if (await handlePartytownProxy(req, res, store.getState().config.partytownProxiedURLs ?? []))
        return
    } catch (e) {
      return next(e)
    }
    next()
  })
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
          process.env.ENABLE_GATSBY_REFRESH_ENDPOINT ||
          process.env.GATSBY_EXPERIMENTAL_ENABLE_REFRESH
        ) {
          const chunks: Buffer[] = []
          for await (const chunk of req) chunks.push(chunk)
          let webhookBody = {}
          try {
            webhookBody = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")
          } catch {}
          await apiRunnerNode("sourceNodes", {
            traceId: "refresh-sourceNodes",
            waitForCascadingActions: true,
            webhookBody,
          })
          return res.status(200).send("ok")
        }
        return res
          .status(404)
          .send("Refresh endpoint disabled. Set ENABLE_GATSBY_REFRESH_ENDPOINT=true")
      }
      if (pathname.startsWith("/page-data/")) {
        if (pathname === "/page-data/app-data.json")
          return res.json({ webpackCompilationHash: "develop" })
        const sq = /^\/page-data\/sq\/d\/(.+)\.json$/.exec(pathname)
        if (sq) return res.json({ data: staticResults.get(sq[1]!) })
        const m = /^\/page-data\/(.*)\/page-data\.json$/.exec(pathname)
        if (m) {
          const raw = m[1] === "index" ? "/" : `/${m[1]}`
          const page = findPageForPath(raw)
          if (!page) return res.status(404).json({})
          res.setHeader("Cache-Control", "no-store")
          return res.json(await getPageData(page))
        }
      }
      if (pathname.startsWith("/slice-data/")) {
        const name = pathname.slice("/slice-data/".length).replace(/\.json$/, "")
        const data = await getSliceData(name)
        return data ? res.json(data) : res.status(404).json({})
      }
    } catch (e) {
      return next(e)
    }
    next()
  })
  await apiRunnerNode("onCreateDevServer", { app, store, graphql: graphqlForApis })
  if (typeof config.developMiddleware === "function") config.developMiddleware(app)
  app.use(vite.middlewares)
  app.use(async (req: any, res: any, next: any) => {
    if (req.method !== "GET" && req.method !== "HEAD") return next()
    const accept = String(req.headers.accept ?? "")
    const pathname: string = (req.url ?? "/").split("?")[0]
    if (!accept.includes("text/html") && !pathname.endsWith("/") && path.extname(pathname))
      return next()
    try {
      let page = findPageForPath(pathname)
      let status = 200
      if (!page) {
        status = 404
        page = notFoundPage()
        if (!page) return res.status(404).type("html").send(dev404Html(pathname))
      }
      const { html } = await renderHtml(req.url ?? pathname, page, status)
      res.status(status).type("html").send(html)
    } catch (e) {
      next(e)
    }
  })

  // ---- watching & data refresh --------------------------------------------------------------
  let refreshing = false
  let refreshTimer: NodeJS.Timeout | undefined
  let queued = false
  const notifyClients = () =>
    vite.environments.client.hot.send({
      type: "custom",
      event: "little-gatsby:data-update",
      data: {},
    })

  async function refreshQueries() {
    extraction = (async () => {
      clearDocumentCache()
      await extractAndCompileQueries()
    })()
    await extraction
    const changed = await runStaticQueries()
    for (const hash of changed)
      await invalidateVirtualModule(vite, `${VIRTUAL.staticQueryPrefix}${hash}`)
    pageDataCache.clear()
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
    for (const p of createdBefore) if (!touched.has(p)) deletePage({ path: p })
    const componentsChanged =
      [...getPageComponents().keys()].sort().join() !==
      [...new Set([...before.values()].map((p) => p.componentChunkName))].sort().join()
    if (componentsChanged) await invalidateVirtualModule(vite, VIRTUAL.asyncRequires)
  }

  async function onDataChange() {
    if (refreshing) {
      queued = true
      return
    }
    refreshing = true
    try {
      await waitForCascade()
      const activity = reporter.activityTimer("refreshing data")
      activity.start()
      await buildSchema()
      await refreshPages()
      await refreshQueries()
      notifyClients()
      activity.end()
    } catch (e) {
      reporter.error(e)
    } finally {
      refreshing = false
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
  const isInternal = (action: any) =>
    action.plugin?.name === "internal-data-bridge" ||
    action.payload?.internal?.type === "SitePage" ||
    refreshing
  for (const type of [
    "CREATE_NODE",
    "DELETE_NODE",
    "ADD_FIELD_TO_NODE",
    "ADD_CHILD_NODE_TO_PARENT_NODE",
  ]) {
    emitter.on(type, (action: any) => {
      if (!isInternal(action)) scheduleRefresh()
    })
  }

  const pageDirs = store
    .getState()
    .flattenedPlugins.filter((p) => p.name === "gatsby-plugin-page-creator")
    .map((p) => slash(p.resolve))
  let fileTimer: NodeJS.Timeout | undefined
  const pendingFiles = new Set<string>()
  let pageFilesChanged = false
  const restartFiles = ["gatsby-config", "gatsby-node"].map((b) => slash(path.join(directory, b)))
  vite.watcher.on("all", (event, file) => {
    const f = slash(file)
    if (f.includes("/node_modules/") || f.includes("/.cache/") || f.includes("/public/")) return
    if (restartFiles.some((r) => f.startsWith(`${r}.`))) {
      reporter.warn(
        `${path.basename(f)} changed – restart "little-gatsby develop" to apply the change.`,
      )
      return
    }
    if (!/\.(m|c)?[jt]sx?$/.test(f)) return
    if ((event === "add" || event === "unlink") && pageDirs.some((d) => f.startsWith(`${d}/`)))
      pageFilesChanged = true
    pendingFiles.add(f)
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
            traceId: "dev-createPagesStatefully",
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
          await refreshQueries()
          const after = JSON.stringify(
            [...store.getState().components.values()].map((c) => c.query),
          )
          if (before !== after) notifyClients()
        }
      } catch (e) {
        reporter.error(e)
      }
    }, 60)
  })

  // ---- listen ----------------------------------------------------------------------------------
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
  reporter.log("")
  reporter.success(
    `You can now view your site in the browser:\n\n  http://${host}:${port}/\n\n  View GraphiQL, an in-browser IDE, to explore your site's data and schema\n\n  http://${host}:${port}/___graphql\n`,
  )
  reporter.info(
    `development server running on ${runtimeName} (Vite ${(await import("vite")).version})`,
  )
  return {
    server: httpServer,
    vite,
    port,
    async close() {
      await vite.close()
      const closed = new Promise((r) => httpServer.close(r))
      // (keep-alive connections of open browser tabs would keep the server open)
      httpServer.closeAllConnections?.()
      await closed
      // keep nodes and plugin caches for the next run (the sqlite store buffers writes)
      await persistState()
    },
  }
}
