import { components } from "virtual:little-gatsby/async-requires"
import matchPaths from "virtual:little-gatsby/match-paths"
import notFoundPages from "virtual:little-gatsby/not-found-pages"
import { pick } from "./router/utils"
import {
  isNotFoundPageFor,
  isNotFoundPageIn,
  isNotFoundPageUrl,
  notFoundCandidates,
  notFoundLookupPath,
  ROOT_NOT_FOUND_PAGE,
} from "./not-found"
import type { createApiRunner } from "./api-runner"
import {
  API_disableCorePrefetching,
  API_onPostPrefetchPathname,
  API_onPrefetchPathname,
  MATCH_PATHS,
  NOT_FOUND_SECTIONS,
} from "./build-flags"

export interface PageData {
  componentChunkName: string
  path: string
  matchPath?: string
  result: { data?: any; pageContext?: Record<string, any> }
  staticQueryHashes?: string[]
}

export interface PageResources {
  component: any
  head?: any
  json: { data?: any; pageContext?: Record<string, any> }
  page: {
    componentChunkName: string
    path: string
    matchPath?: string
    webpackCompilationHash: string
  }
  staticQueryHashes: string[]
  notFound?: boolean
}

const isDev = process.env.NODE_ENV !== "production"
let componentLoaders: Record<string, () => Promise<any>> = components
/** the 404 pages of site sections (gatsby-config `notFoundPages`), longest prefix first */
let notFoundEntries = NOT_FOUND_SECTIONS ? notFoundPages : []
const notFoundListeners = new Set<() => void>()

// Stop HMR propagation here: new page components / match paths must never re-instantiate the runtime.
const hot = (import.meta as any).hot
if (hot) {
  hot.accept(
    [
      "virtual:little-gatsby/async-requires",
      "virtual:little-gatsby/match-paths",
      "virtual:little-gatsby/not-found-pages",
    ],
    ([asyncRequires, mp, nf]: any[]) => {
      if (asyncRequires?.components) componentLoaders = asyncRequires.components
      if (mp?.default) {
        rankedMatchPaths.length = 0
        rankedMatchPaths.push(...mp.default)
        pathCache.clear()
      }
      if (nf?.default) {
        notFoundEntries = nf.default
        loader.forgetNotFound()
        for (const listener of notFoundListeners) listener()
      }
    },
  )
}

export function stripPrefix(str: string, prefix = ""): string {
  if (!prefix) return str
  if (str === prefix) return "/"
  if (str.startsWith(`${prefix}/`)) return str.slice(prefix.length)
  return str
}

/** Gatsby's normalizePagePath: removes the trailing slash (except for `/`) */
export function normalizePagePath(path: string): string {
  if (path === "/") return path
  return path.endsWith("/") ? path.slice(0, -1) : path
}

function decode(path: string) {
  try {
    return decodeURIComponent(path)
  } catch {
    return path
  }
}

const rankedMatchPaths = MATCH_PATHS ? [...matchPaths] : []
const pathCache = new Map<string, string>()

/** `pick` for a decoded pathname: it decodes params again, which throws for e.g. "/a/100%" */
function safePick<T extends { path: string }>(routes: T[], uri: string) {
  try {
    return pick(routes, uri)
  } catch {
    return null
  }
}

/** Finds the page path for a browser pathname, considering matchPaths (client-only routes). */
export function findPath(rawPathname: string): string {
  const pathname = decode(stripPrefix(rawPathname.split("?")[0]!.split("#")[0]!, __BASE_PATH__))
  const cached = pathCache.get(pathname)
  if (cached) return cached
  let found: string | undefined
  if (MATCH_PATHS && !isDev && rankedMatchPaths.length) {
    const result = safePick(
      rankedMatchPaths.map((m) => ({ path: m.matchPath, page: m.path })),
      pathname,
    ) as any
    if (result) found = result.route.page
  }
  const resolved = found ?? normalizePagePath(pathname)
  pathCache.set(pathname, resolved)
  return resolved
}

export function findMatchPath(rawPathname: string): string | null {
  if (!MATCH_PATHS) return null
  const pathname = decode(stripPrefix(rawPathname, __BASE_PATH__))
  const result = safePick(
    rankedMatchPaths.map((m) => ({ path: m.matchPath })),
    pathname,
  )
  return result ? result.route.path : null
}

/** Params of the current matchPath (Gatsby's grabMatchParams) */
export function grabMatchParams(rawPathname: string, matchPath?: string): Record<string, string> {
  if (!MATCH_PATHS || !matchPath) return {}
  const pathname = decode(stripPrefix(rawPathname, __BASE_PATH__))
  const result = safePick([{ path: matchPath }], pathname)
  return result ? result.params : {}
}

const lookupPath = (rawPath: string) => notFoundLookupPath(rawPath, __BASE_PATH__)

/** the 404 page unknown URLs like `rawPath` get: their section's (`notFoundPages`) or "/404.html" */
export function findNotFoundPath(rawPath: string): string {
  if (!NOT_FOUND_SECTIONS) return ROOT_NOT_FOUND_PAGE
  return notFoundCandidates(notFoundEntries, lookupPath(rawPath))[0]!
}

/** whether the page is a 404 page: "/404.html" or the 404 page of a site section */
export function isNotFoundPagePath(pagePath: string | undefined): boolean {
  if (!NOT_FOUND_SECTIONS) return pagePath === ROOT_NOT_FOUND_PAGE
  return !!pagePath && isNotFoundPageIn(notFoundEntries, pagePath)
}

/** whether the page is the 404 page unknown URLs like `rawPath` get */
export function isNotFoundPageForUrl(pagePath: string, rawPath: string): boolean {
  if (!NOT_FOUND_SECTIONS) return pagePath === ROOT_NOT_FOUND_PAGE
  return isNotFoundPageFor(notFoundEntries, pagePath, lookupPath(rawPath))
}

/** whether the URL's page `urlPage` is the 404 page `pagePath` itself (e.g. "/404/" of "/404.html") */
export function isNotFoundPageOwnUrl(pagePath: string, urlPage: string): boolean {
  return isNotFoundPageUrl(notFoundEntries, pagePath, urlPage)
}

/** whether site sections have their own 404 pages (`notFoundPages`) */
export function hasNotFoundSections(): boolean {
  return NOT_FOUND_SECTIONS && notFoundEntries.length > 0
}

/** develop: calls `listener` after the list of 404 pages changed (HMR) */
export function onNotFoundPagesChange(listener: () => void): () => void {
  notFoundListeners.add(listener)
  return () => notFoundListeners.delete(listener)
}

export function createPageDataUrl(pagePath: string): string {
  const fixed = pagePath === "/" ? "index" : normalizePagePath(pagePath).replace(/^\//, "")
  return `${__PATH_PREFIX__}/page-data/${fixed}/page-data.json`
}

async function fetchJson<T>(url: string): Promise<T | null> {
  try {
    const res = await fetch(url, { cache: isDev ? "no-store" : "default" })
    if (!res.ok) return null
    const text = await res.text()
    if (!text || text.trimStart().startsWith("<")) return null
    return JSON.parse(text) as T
  } catch {
    return null
  }
}

/** the gatsby-browser API runner: client.tsx sets it when a plugin implements a prefetch API */
const browserApiRunner = (): ReturnType<typeof createApiRunner> | undefined =>
  (globalThis as any).___lgBrowserApiRunner

type Status = { promise: Promise<PageResources | null>; value?: PageResources | null }
type LoadedPageData = { pageData: PageData | null; notFound: boolean }

class PageLoader {
  private resources = new Map<string, Status>()
  private prefetched = new Set<string>()
  private componentPromises = new Map<string, Promise<any>>()
  /** page-data of 404 pages by page path (production) */
  private notFoundData = new Map<string, Promise<PageData | null>>()
  pageDb = new Map<string, PageResources>()
  buildHash = ""

  constructor() {
    // This instance is window.___loader. Like Gatsby's publicLoader, its methods must work when
    // called detached – sites wrap them, e.g. in gatsby-browser:
    //   const { loadPage } = window.___loader
    //   window.___loader.loadPage = async (url) => patch(await loadPage(url))
    // (the runtime calls `loader.loadPage(…)`, so such overrides apply to navigation, as in Gatsby)
    for (const key of Object.getOwnPropertyNames(PageLoader.prototype)) {
      const value = (this as any)[key]
      if (key !== "constructor" && typeof value === "function")
        (this as any)[key] = value.bind(this)
    }
  }

  setBuildHash(hash: string) {
    this.buildHash = hash
  }

  private loadComponent(chunkName: string) {
    let p = this.componentPromises.get(chunkName)
    if (!p) {
      const loader = componentLoaders[chunkName]
      if (!loader) return Promise.reject(new Error(`Unknown page component "${chunkName}"`))
      p = loader()
      p.catch(() => this.componentPromises.delete(chunkName))
      this.componentPromises.set(chunkName, p)
    }
    return p
  }

  /** Builds page resources from page data that is already known (initial render / dev) */
  async resourcesFromPageData(pageData: PageData, notFound = false): Promise<PageResources> {
    const mod = await this.loadComponent(pageData.componentChunkName)
    return {
      component: mod.default,
      head: mod.Head,
      json: pageData.result ?? {},
      page: {
        componentChunkName: pageData.componentChunkName,
        path: pageData.path,
        matchPath: pageData.matchPath,
        webpackCompilationHash: this.buildHash,
      },
      staticQueryHashes: pageData.staticQueryHashes ?? [],
      notFound,
    }
  }

  async loadPageDataJson(rawPath: string): Promise<LoadedPageData> {
    const pagePath = findPath(rawPath)
    const pageData = await fetchJson<PageData>(createPageDataUrl(pagePath))
    if (pageData) return { pageData, notFound: false }
    return { pageData: await this.notFoundPageData(rawPath, pagePath), notFound: true }
  }

  private fetchNotFoundPageData(pagePath: string): Promise<PageData | null> {
    if (isDev) return fetchJson<PageData>(createPageDataUrl(pagePath))
    let data = this.notFoundData.get(pagePath)
    if (!data) {
      const fetched = fetchJson<PageData>(createPageDataUrl(pagePath))
      fetched.then((d) => {
        if (!d && this.notFoundData.get(pagePath) === fetched) this.notFoundData.delete(pagePath)
      })
      this.notFoundData.set(pagePath, fetched)
      data = fetched
    }
    return data
  }

  /** page-data of the 404 page for `rawPath`: its section's, else the site's – never `requested`'s */
  private async notFoundPageData(rawPath: string, requested?: string): Promise<PageData | null> {
    const candidates = NOT_FOUND_SECTIONS
      ? notFoundCandidates(notFoundEntries, lookupPath(rawPath))
      : [ROOT_NOT_FOUND_PAGE]
    for (const candidate of candidates) {
      if (requested !== undefined && normalizePagePath(candidate) === normalizePagePath(requested))
        continue
      const pageData = await this.fetchNotFoundPageData(candidate)
      if (pageData) return pageData
    }
    return null
  }

  loadPage(rawPath: string): Promise<PageResources | null> {
    return this.loadOnce(findPath(rawPath), () => this.loadPageDataJson(rawPath))
  }

  /** the 404 page for `rawPath`, a URL known to have no page (the server answered it with a 404 page) */
  loadNotFoundPage(rawPath: string): Promise<PageResources | null> {
    return this.loadOnce(findPath(rawPath), async () => ({
      pageData: await this.notFoundPageData(rawPath),
      notFound: true,
    }))
  }

  private loadOnce(
    pagePath: string,
    load: () => Promise<LoadedPageData>,
  ): Promise<PageResources | null> {
    const existing = this.resources.get(pagePath)
    if (existing) return existing.promise
    const status = { promise: Promise.resolve(null) } as Status
    status.promise = (async () => {
      const { pageData, notFound } = await load()
      if (!pageData) {
        status.value = null
        return null
      }
      const resources = await this.resourcesFromPageData(pageData, notFound)
      status.value = resources
      this.pageDb.set(pagePath, resources)
      return resources
    })()
    status.promise.catch(() => this.resources.delete(pagePath))
    this.resources.set(pagePath, status)
    return status.promise
  }

  loadPageSync(rawPath: string): PageResources | undefined {
    const status = this.resources.get(findPath(rawPath))
    return status?.value ?? undefined
  }

  /** Seeds the cache (initial page, dev updates) */
  setPageResources(rawPath: string, resources: PageResources) {
    const pagePath = findPath(rawPath)
    this.resources.set(pagePath, { promise: Promise.resolve(resources), value: resources })
    this.pageDb.set(pagePath, resources)
  }

  invalidate(rawPath?: string) {
    if (!rawPath) {
      this.resources.clear()
      this.notFoundData.clear()
      pathCache.clear()
      return
    }
    this.resources.delete(findPath(rawPath))
  }

  /** drops what was loaded for unknown URLs (develop: the list of 404 pages changed) */
  forgetNotFound() {
    this.notFoundData.clear()
    for (const [pagePath, status] of this.resources) {
      if (status.value === null || status.value?.notFound) {
        this.resources.delete(pagePath)
        this.pageDb.delete(pagePath)
        this.prefetched.delete(pagePath)
      }
    }
  }

  isPageNotFound(rawPath: string) {
    return !!this.loadPageSync(rawPath)?.notFound
  }

  shouldPrefetch(): boolean {
    if (typeof navigator === "undefined") return false
    const connection = (navigator as any).connection
    if (connection && (connection.effectiveType || "").includes("2g")) return false
    if (connection?.saveData) return false
    return true
  }

  prefetch(rawPath: string): boolean {
    if (!this.shouldPrefetch()) return false
    const pagePath = findPath(rawPath)
    if (this.prefetched.has(pagePath)) return true
    this.prefetched.add(pagePath)
    this.loadPage(rawPath).catch(() => {})
    return true
  }

  /** gatsby-link API: prefetch when a link becomes visible */
  enqueue(rawPath: string): { abort(): void } {
    const prefetchArgs = { pathname: rawPath }
    if (
      API_disableCorePrefetching &&
      browserApiRunner()?.apiRunner("disableCorePrefetching").some(Boolean)
    )
      return { abort() {} }
    if (API_onPrefetchPathname) browserApiRunner()?.apiRunner("onPrefetchPathname", prefetchArgs)
    if (this.prefetch(rawPath)) {
      const loaded = this.loadPage(rawPath)
      if (API_onPostPrefetchPathname)
        loaded
          .then(() => browserApiRunner()?.apiRunner("onPostPrefetchPathname", prefetchArgs))
          .catch(() => {})
      else loaded.catch(() => {})
    }
    return { abort() {} }
  }

  /** gatsby-link API: user hovers a link – load with high priority */
  hovering(rawPath: string) {
    this.loadPage(rawPath).catch(() => {})
  }

  getResourceURLsForPathname(rawPath: string): string[] {
    const pagePath = findPath(rawPath)
    const urls = [createPageDataUrl(pagePath)]
    // an unknown URL: the page-data of the 404 page it got, too (gatsby-plugin-offline caches them)
    const loaded = this.resources.get(pagePath)?.value
    if (loaded?.notFound) urls.push(createPageDataUrl(loaded.page.path))
    return urls
  }
}

export const loader = new PageLoader()
